"""Pipeline de ingesta: Excel ancho → formato largo → embeddings → store semántico.

Mecánica (PRD del módulo de consulta semántica):

1. El export de campo viene **ancho**: una fila por individuo, una columna
   por pregunta, y el encabezado de cada columna es el `codigo` de la
   pregunta.
2. Se despivota a **largo**: una fila por (individuo, pregunta).
3. En las cerradas, el valor suele ser un código; se resuelve a su etiqueta
   con el mapa de `opciones` antes de embeber.
4. El texto a vectorizar se compone como `"pregunta → respuesta"`.
5. Se embebe en lotes y se hace upsert; re-ingestar el mismo estudio no
   duplica (unicidad por individuo+pregunta).

El puente entre stores: la columna de identidad del Excel trae el id que usó
la plataforma de campo (Dooblo, Alchemer). Ese id se traduce a `id_persona`
**en el store de bóveda** contra `alias_origen`. Lo único que cruza al store semántico es
el `id_persona`. La PII se queda de este lado.
"""

import re

from . import consentimiento, db, embeddings as mod_embeddings, preferencias, semantica
from .errores import DatosInvalidos, NoEncontrado


def _etiqueta(valor, opciones):
    """Resuelve un código a su etiqueta. Si no es un código conocido, el
    valor ya es texto (abierta, numérica, o etiqueta directa)."""
    if opciones and valor is not None:
        clave = str(valor).strip()
        if clave in opciones:
            return str(opciones[clave])
    return None if valor is None else str(valor).strip()


def componer_texto(texto_pregunta, etiqueta_respuesta):
    """El string exacto que se vectoriza. Se guarda tal cual en
    `texto_embebido` para poder auditar por qué algo matcheó."""
    return f"{texto_pregunta.strip()} → {etiqueta_respuesta.strip()}"


# ── Fase 8 · Qué se embebe de cada celda ────────────────────────────
#
# Por qué una celda no genera respuesta. `vacia` existía desde siempre; las
# otras dos son decisiones de normalización que el analista confirmó (R8.1 y
# R8.5) y se cuentan aparte, porque el resultado tiene que poder decir
# cuántas respuestas se descartaron por cada motivo.
VACIA = "vacia"
NO_MARCADA = "no_marcada"
NO_RESPUESTA = "no_respuesta"


def _comparable(valor):
    """Cómo se comparan los códigos y etiquetas de las decisiones: sin
    mayúsculas ni espacios de más. «No sabe», «no sabe » y «NO SABE» son el
    mismo valor de no respuesta."""
    return " ".join(str(valor).split()).lower() if valor is not None else ""


def respuesta_de(pregunta, valor):
    """`(etiqueta, texto_embebido, motivo)` de una celda.

    **Es la única implementación de «qué se embebe»**: la usan la ingesta
    (`despivotar`), la vista previa (R8.8) y el reproceso (R8.9). Si cada uno
    compusiera el texto por su cuenta, la vista previa mostraría una cosa y
    la ingesta escribiría otra, que es exactamente lo que la vista previa
    existe para impedir.

    Si la celda no genera respuesta devuelve `(None, None, motivo)`.

    Las decisiones de normalización viajan **en la pregunta** y son todas
    opcionales: una pregunta sin ellas se embebe exactamente como antes de la
    Fase 8. Ninguna se aplica sola —el sistema las propone, el analista las
    confirma— y por eso acá solo se leen.

    * `solo_marcadas` + `valores_marcados` — R8.1: de una batería de
      dicotómicas solo entra lo marcado. Lo no marcado no es información, es
      el reverso de una ausencia.
    * `excluir_valores` — R8.5: los códigos (o etiquetas) de no respuesta que
      se decidió no ingestar.
    * `prefijo_respuesta` — R8.3: una «Otro: especificar» fusionada con su
      cerrada se embebe como «¿Qué marca fumás? → Otra: Nevada Blue».
    """
    if valor is None or str(valor).strip() == "":
        return None, None, VACIA
    crudo = str(valor).strip()
    opciones = pregunta.get("opciones")

    if pregunta.get("solo_marcadas"):
        marcados = {_comparable(v) for v in (pregunta.get("valores_marcados") or ["1"])}
        if _comparable(crudo) not in marcados:
            return None, None, NO_MARCADA

    etiqueta = _etiqueta(crudo, opciones)
    excluir = {_comparable(v) for v in (pregunta.get("excluir_valores") or [])}
    if excluir and (_comparable(crudo) in excluir or _comparable(etiqueta) in excluir):
        return None, None, NO_RESPUESTA
    if not etiqueta:
        return None, None, VACIA

    prefijo = (pregunta.get("prefijo_respuesta") or "").strip()
    mostrada = f"{prefijo} {etiqueta}" if prefijo else etiqueta
    return etiqueta, componer_texto(pregunta["texto"], mostrada), None


def sin_identificadoras(preguntas, demograficas, *columnas):
    """Las preguntas del estudio: las del archivo menos las que identifican.

    `columnas` son la que identifica a la persona y la del ID de respuesta,
    **como se llaman en el archivo**. Desde la carga mixta (D93) el plan
    identifica por `reconocimiento.COLUMNA_PERSONA`, así que `despivotar`
    —que saltea la columna por la que identifica— ya no reconoce a la
    original: un celular o un correo que viniera en la lista se embebía
    (D110). Es la regla dura #1, y por eso no alcanza con que la pantalla no
    la mande.

    Una marcada como demográfica se queda: no se embebe —la saca
    `cargas.ingestar`— y su valor va a la ficha, en la bóveda.
    """
    identifican = {str(c).strip() for c in columnas if c} - set(demograficas or {})
    return [p for p in preguntas or []
            if str(p.get("codigo") or "").strip() not in identifican]


def despivotar(filas, preguntas, columna_id, descartes=None):
    """Ancho → largo. Devuelve `[(id_en_origen, codigo, etiqueta, texto)]`.

    Las celdas vacías se descartan: una no-respuesta no es una respuesta y
    no debe generar un embedding. Desde la Fase 8 tampoco entran las
    opciones no marcadas de una batería ni los valores de no respuesta, si
    el analista lo decidió así; `descartes`, si se pasa, cuenta cuántas
    celdas quedaron afuera por cada uno de esos dos motivos.
    """
    por_codigo = {p["codigo"]: p for p in preguntas}
    largo = []
    for fila in filas:
        id_origen = str(fila.get(columna_id) or "").strip()
        if not id_origen:
            continue
        for codigo, valor in fila.items():
            if codigo == columna_id or codigo not in por_codigo:
                continue
            etiqueta, texto, motivo = respuesta_de(por_codigo[codigo], valor)
            if motivo:
                if descartes is not None and motivo != VACIA:
                    descartes[motivo] = descartes.get(motivo, 0) + 1
                continue
            largo.append((id_origen, codigo, etiqueta, texto))
    return largo


def _descartadas(descartes):
    """Las dos claves sumables del resultado, siempre presentes."""
    return {
        "descartadas_no_marcadas": descartes.get(NO_MARCADA, 0),
        "descartadas_no_respuesta": descartes.get(NO_RESPUESTA, 0),
    }


# ── R3.12 · Qué tipo de identificador trae la columna ────────────────
#
# El mapeo se apoyaba siempre en `alias_origen`, o sea en el id que la
# plataforma de campo le puso al respondente. Eso asume que ese id es estable
# por persona entre estudios, y no lo es: cada encuesta genera ids nuevos para
# el mismo individuo. Al ingestar un estudio nuevo no matcheaba ninguna fila y
# todas caían en `sin_mapear`, con la ingesta en cero y nada roto.
#
# La salida es que el identificador del sistema viaje **hacia** el campo en
# vez de adivinarlo a la vuelta: la muestra se exporta con `id_persona`, se
# precarga en el instrumento y vuelve en el archivo.
POR_ID_PERSONA = "id_persona"
POR_ALIAS = "alias"
POR_DOCUMENTO = "documento"
POR_EMAIL = "email"
# PEDIDO del celular como identificador: el celular ya era la tercera clave
# de `dedup.resolver` para *crear* personas sin duplicarlas; tiene que servir
# también para *encontrarlas*, con las mismas reglas (E.164, una sola
# titular). Es el caso de un panel que trabaja por teléfono y WhatsApp.
POR_CELULAR = "celular"
TIPOS_DE_IDENTIFICADOR = (POR_ID_PERSONA, POR_ALIAS, POR_DOCUMENTO, POR_EMAIL,
                          POR_CELULAR)

# R-CTL.4 — cómo se nombra cada tipo en un aviso: «2 no se pudieron
# identificar **como id de la plataforma de campo**». Sin el tipo, un aviso
# de «no identificados» con el tipo equivocado parecía gente que no existe.
ETIQUETAS_DE_IDENTIFICADOR = {
    POR_ID_PERSONA: "id_persona del sistema",
    POR_ALIAS: "id de la plataforma de campo",
    POR_DOCUMENTO: "documento",
    POR_EMAIL: "correo",
    POR_CELULAR: "celular",
}

# Por qué una fila no resolvió. Se arreglan distinto, y una lista sin motivo
# obliga a adivinar cuál pasó.
FORMATO_INVALIDO = "formato_invalido"
NO_ENCONTRADO = "no_encontrado"
SIN_ALIAS = "sin_alias_para_ese_origen"
# El número lo tiene más de una persona: un celular puede ser de un hogar, no
# de una persona. La fila no se asigna a ninguna, igual que en el dedup.
CELULAR_COMPARTIDO = "celular_compartido"
# PEDIDO encuestas sin convocatoria — un valor sin ninguna letra ni dígito
# («...........», «-----») no identifica a nadie, en ningún tipo. Una
# columna de celular sucia hizo que «...........» se aceptara como id de la
# plataforma y se creara una persona con él.
IDENTIFICADOR_INVALIDO = "identificador_invalido"


def tiene_contenido(valor):
    """¿Tiene al menos una letra o un dígito? Lo que no, es relleno."""
    return any(c.isalnum() for c in str(valor or ""))


def separar_invalidos(valores):
    """`(validos, motivos)`: los valores sin letras ni dígitos van a
    `motivos` como `identificador_invalido` y no se buscan."""
    validos = [v for v in valores if tiene_contenido(v)]
    return validos, {v: IDENTIFICADOR_INVALIDO for v in valores if not tiene_contenido(v)}

# Lo que puede traer una celda de celular para tomarla como número: dígitos,
# un `+` adelante y los separadores habituales. `normalizar_celular` es más
# generosa —le saca todo lo que no es dígito a «solo WhatsApp 095093112»—, y
# para el alta está bien; para decidir **de quién** es una fila, un texto con
# palabras alrededor del número no es un identificador.
_CELULAR_ESCRITO = re.compile(r"^\+?[\d\s().-]+$")

_UUID = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE
)


def tipo_sugerido(valores):
    """R-CTL.4 — el tipo que conviene proponer para una columna, por la forma
    de sus valores. Hoy, uno solo: si **todos** los valores no vacíos tienen
    forma de `id_persona` (UUID), es la muestra precargada que volvió del
    campo, y buscarla como id de la plataforma no encuentra a nadie. Sin
    valores, o con uno solo que no lo sea, no se propone nada: proponer es
    ayudar, no adivinar."""
    vistos = [str(v).strip() for v in valores or [] if str(v or "").strip()]
    if vistos and all(_UUID.match(v) for v in vistos):
        return POR_ID_PERSONA
    return None


def resolver_identificadores(conn_boveda, tipo, valores, origen=None):
    """Traduce lo que trae la columna de identidad a `id_persona`.

    Devuelve `(mapa, motivos)`, donde `motivos` dice por qué cada valor que no
    resolvió no resolvió.
    """
    if tipo not in TIPOS_DE_IDENTIFICADOR:
        raise DatosInvalidos(
            f"«{tipo}» no es un tipo de identificador conocido.",
            {"tipos_validos": list(TIPOS_DE_IDENTIFICADOR)},
        )
    valores = [str(v).strip() for v in dict.fromkeys(valores) if str(v).strip()]
    valores, invalidos = separar_invalidos(valores)
    if not valores:
        return {}, invalidos
    mapa, motivos = _resolver_validos(conn_boveda, tipo, valores, origen)
    return mapa, {**invalidos, **motivos}


def _resolver_validos(conn_boveda, tipo, valores, origen):
    if tipo == POR_ALIAS:
        if not origen:
            raise DatosInvalidos(
                "Para mapear por alias hace falta declarar el origen (la "
                "plataforma de campo que emitió esos ids)."
            )
        mapa, _ = mapear_a_id_persona(conn_boveda, origen, valores)
        return mapa, {v: SIN_ALIAS for v in valores if v not in mapa}

    if tipo == POR_ID_PERSONA:
        # Un uuid mal formado no se puede ni consultar: Postgres aborta la
        # transacción entera con un error de tipo. Se filtran antes, y se
        # informan aparte de los que sí son uuid pero no existen —un typo y
        # una persona borrada por baja se arreglan de forma distinta—.
        motivos = {v: FORMATO_INVALIDO for v in valores if not _UUID.match(v)}
        candidatos = [v for v in valores if v not in motivos]
        existentes = {
            str(f["id_persona"]).lower()
            for f in db.todas(
                conn_boveda,
                "select id_persona from persona where id_persona = any(%s::uuid[])",
                (candidatos,),
            )
        } if candidatos else set()
        mapa = {v: v.lower() for v in candidatos if v.lower() in existentes}
        motivos.update({v: NO_ENCONTRADO for v in candidatos if v not in mapa})
        return mapa, motivos

    if tipo == POR_CELULAR:
        return _resolver_por_celular(conn_boveda, valores)

    columna = "documento" if tipo == POR_DOCUMENTO else "email"
    comparacion = (
        "documento = any(%s)" if tipo == POR_DOCUMENTO
        else "lower(email) = any(%s)"
    )
    buscados = valores if tipo == POR_DOCUMENTO else [v.lower() for v in valores]
    filas = db.todas(
        conn_boveda,
        f"select {columna}, id_persona from persona where {comparacion}",
        (buscados,),
    )
    encontrados = {
        (f[columna] if tipo == POR_DOCUMENTO else (f[columna] or "").lower()):
            str(f["id_persona"])
        for f in filas
    }
    mapa, motivos = {}, {}
    for valor in valores:
        clave = valor if tipo == POR_DOCUMENTO else valor.lower()
        if clave in encontrados:
            mapa[valor] = encontrados[clave]
        else:
            motivos[valor] = NO_ENCONTRADO
    return mapa, motivos


def _resolver_por_celular(conn_boveda, valores):
    """Cada celular del archivo, en E.164, contra `persona.celular`.

    Con las cautelas del dedup (D64): se asigna solo si **una** persona tiene
    ese número; si lo tienen varias, `celular_compartido` y a ninguna. Se
    compara normalizado, así «095 093 112», «95093112» y «+598 95093112» son
    el mismo. Un celular guardado en otro formato no coincide con nada, que es
    lo seguro (lo mismo que dice la `0022` para el dedup).

    No se registra alias de la plataforma, a diferencia del documento y el
    correo (`encuestas._sembrar_alias`): un alias fijaría el
    número a esa persona para siempre y la carga siguiente se saltearía la
    pregunta de si sigue teniendo una sola titular.
    """
    motivos, normalizados = {}, {}
    for valor in valores:
        e164 = (preferencias.normalizar_celular(valor)
                if _CELULAR_ESCRITO.match(valor) else None)
        if e164:
            normalizados[valor] = e164
        else:
            motivos[valor] = FORMATO_INVALIDO

    titulares = {}
    if normalizados:
        for fila in db.todas(
                conn_boveda,
                "select celular, id_persona from persona where celular = any(%s)",
                (sorted(set(normalizados.values())),)):
            titulares.setdefault(fila["celular"], []).append(str(fila["id_persona"]))

    mapa = {}
    for valor, e164 in normalizados.items():
        ids = titulares.get(e164, [])
        if len(ids) == 1:
            mapa[valor] = ids[0]
        else:
            motivos[valor] = CELULAR_COMPARTIDO if ids else NO_ENCONTRADO
    return mapa, motivos


def mapear_a_id_persona(conn_boveda, origen, ids_en_origen):
    """Traduce ids de la plataforma de campo a `id_persona`, contra la
    bóveda. Devuelve `(mapa, sin_mapear)`."""
    ids = [str(i) for i in dict.fromkeys(ids_en_origen)]
    if not ids:
        return {}, []
    filas = db.todas(
        conn_boveda,
        """
        select id_en_origen, id_persona
          from alias_origen
         where origen = %s and id_en_origen = any(%s)
        """,
        (origen, ids),
    )
    mapa = {f["id_en_origen"]: str(f["id_persona"]) for f in filas}
    return mapa, [i for i in ids if i not in mapa]


def _por_que_no_entro_nada(ids_origen, sin_mapear, motivos, bloqueadas):
    """El aviso cuando el lote no escribió nada.

    «Ninguna respuesta quedó habilitada para ingestar» era verdad y no
    servía: no distingue *no matcheó nadie* de *nadie consintió*, que se
    arreglan de forma opuesta. Peor todavía en el caso que lo hizo evidente
    —1131 filas, el 100% sin mapear por falta de alias—, donde el sistema
    tenía toda la información para decir que el modo elegido no era el que
    hacía falta, y en vez de eso mandó a buscar el problema a otro lado.
    """
    total = len(ids_origen)
    todos_sin_mapear = total and len(sin_mapear) == total
    solo_falta_alias = todos_sin_mapear and all(
        motivos.get(i) == SIN_ALIAS for i in sin_mapear)

    if solo_falta_alias:
        return (
            f"Ninguno de los {total} identificadores del archivo corresponde "
            f"a un panelista que ya exista en el sistema. Las personas nuevas "
            f"se crean desde la carga (D93): la revisión las cuenta y pide la "
            f"evidencia de consentimiento. Si tenían que existir, revisá que "
            f"la columna identificadora y el origen sean los correctos.")
    if todos_sin_mapear:
        porque = ", ".join(sorted({motivos.get(i, NO_ENCONTRADO)
                                   for i in sin_mapear}))
        return (
            f"Ninguno de los {total} identificadores del archivo se pudo "
            f"vincular a una persona del sistema ({porque}).")
    if bloqueadas and not sin_mapear:
        return (
            f"Las {len(bloqueadas)} personas del archivo existen, pero "
            f"ninguna tiene vigente el consentimiento de uso semántico, así "
            f"que sus respuestas no se conservan.")
    return (
        f"No entró ninguna respuesta: {len(sin_mapear)} identificador(es) sin "
        f"vincular y {len(bloqueadas)} persona(s) sin consentimiento de uso "
        f"semántico.")


# ── El estudio, según el destino ─────────────────────────────────────

# Lo que la ingesta le dice al store semántico de un estudio, por tipo de
# destino. Una encuesta y una carga guardan lo mismo con nombres distintos
# —la fecha es `fecha_campo` en una y `fecha_estudio` en la otra—, y leer el
# dict de una con los nombres de la otra devuelve `None` sin error: así se
# quedaban sin fecha los cuestionarios de las cargas. La traducción vive acá
# y en ningún otro lado.
_ESTUDIO_POR_DESTINO = {
    "encuesta": """select ref_estudio, nombre, fecha_campo, panel_id
                     from encuesta where id = %s""",
    # D81 — el estudio de una carga es su encuesta: mismo `ref_estudio`,
    # nombre y fecha del estudio. La carga viaja para `respuesta.carga_id`.
    "carga": """select e.ref_estudio, e.nombre, e.fecha_campo, e.panel_id,
                       c.id as carga_id
                  from carga c join encuesta e on e.id = c.encuesta_id
                 where c.id = %s""",
}


def estudio_del_destino(conn_boveda, destino_tipo, destino_id):
    """`{ref_estudio, nombre, fecha_campo, panel_id}` del destino de una
    ingesta, que es todo lo que `ingestar` mira del estudio."""
    consulta = _ESTUDIO_POR_DESTINO.get(destino_tipo)
    if consulta is None:
        raise DatosInvalidos(f"Destino de ingesta desconocido: {destino_tipo!r}.",
                             {"destinos": list(_ESTUDIO_POR_DESTINO)})
    fila = db.una(conn_boveda, consulta, (destino_id,))
    if not fila:
        raise NoEncontrado(f"No existe la {destino_tipo} {destino_id}.")
    return {
        "ref_estudio": str(fila["ref_estudio"]),
        "nombre": fila["nombre"],
        "fecha_campo": fila["fecha_campo"],
        "panel_id": fila["panel_id"],
        "carga_id": fila.get("carga_id"),
    }


def ingestar(
    conn_boveda,
    conn_semantica,
    encuesta,
    preguntas,
    filas,
    columna_id="id_en_origen",
    origen=None,
    proveedor=None,
    mapa_personas=None,
    motivos_sin_mapear=None,
    normalizacion=None,
    con_respuestas=False,
):
    """Corre la ingesta de un estudio. `encuesta` es lo que devuelve
    `estudio_del_destino` (`ref_estudio`, `nombre`, `fecha_campo`,
    `panel_id`), sea el destino una encuesta o una carga.

    Aplica el gate de `uso_semantico`: quien no lo tenga vigente queda fuera
    de la ingesta, y se informa en el resultado. No es un error del lote.

    `normalizacion` (Fase 8) es la configuración de la carga que no es de
    ninguna pregunta en particular —hoy, la lista de valores de no respuesta
    que se usó para detectar—. Se guarda con el cuestionario para que un
    reproceso sepa qué se había decidido.

    `con_respuestas` (R-TEM.6) agrega `respuestas_escritas_detalle`: las
    `(id_persona, codigo, etiqueta)` que se escribieron, para que la carga
    calcule las temáticas de cada persona **con lo que ya tiene en la mano**,
    sin volver a leer el store semántico. No viaja al resumen: quien lo pide
    lo saca del resultado.
    """
    proveedor = proveedor or mod_embeddings.crear()
    ref_estudio = str(encuesta["ref_estudio"])

    descartes = {}
    largo = despivotar(filas, preguntas, columna_id, descartes)
    if not largo:
        return {
            **_descartadas(descartes),
            "ref_estudio": ref_estudio,
            "respuestas_escritas": 0,
            "personas": 0,
            "sin_mapear": [],
            "sin_mapear_detalle": [],
            "sin_consentimiento": [],
            "ids_persona_ingestados": [],
            "aviso": "El archivo no tenía celdas con respuesta.",
        }

    ids_origen = list(dict.fromkeys(r[0] for r in largo))

    # ── Traducción a id_persona: pasa enteramente en el store de bóveda ──
    if mapa_personas:
        mapa = {str(k): str(v) for k, v in mapa_personas.items()}
        sin_mapear = [i for i in ids_origen if i not in mapa]
    elif origen:
        mapa, sin_mapear = mapear_a_id_persona(conn_boveda, origen, ids_origen)
        motivos_sin_mapear = {i: SIN_ALIAS for i in sin_mapear}
    else:
        raise DatosInvalidos(
            "Para ingestar hace falta `origen` (para resolver los alias contra "
            "la bóveda) o un `mapa_personas` explícito."
        )

    # Un id sin letras ni dígitos no identifica a nadie, venga del mapa que
    # venga: si un alias así quedó registrado antes, tampoco se usa.
    motivos_sin_mapear = dict(motivos_sin_mapear or {})
    for i in ids_origen:
        if not tiene_contenido(i):
            mapa.pop(i, None)
            motivos_sin_mapear[i] = IDENTIFICADOR_INVALIDO
            if i not in sin_mapear:
                sin_mapear.append(i)

    # R3.12.d — el motivo por fila. Las tres causas —el valor no es un uuid,
    # el uuid no existe, esa plataforma no tiene ese alias— se arreglan de
    # forma distinta, y una lista sin motivo obliga a adivinar cuál pasó.
    detalle_sin_mapear = [
        {"id_en_origen": i, "motivo": motivos_sin_mapear.get(i, NO_ENCONTRADO)}
        for i in sin_mapear
    ]

    # ── Gate de consentimiento (R1.3 / regla de finalidad) ──
    habilitadas, bloqueadas = consentimiento.filtrar_con_consentimiento(
        conn_boveda, set(mapa.values()), consentimiento.SEMANTICO
    )
    habilitadas = set(habilitadas)

    largo = [
        r for r in largo if r[0] in mapa and mapa[r[0]] in habilitadas
    ]
    if not largo:
        return {
            **_descartadas(descartes),
            "ref_estudio": ref_estudio,
            "respuestas_escritas": 0,
            "personas": 0,
            "sin_mapear": sin_mapear,
            "sin_mapear_detalle": detalle_sin_mapear,
            "sin_consentimiento": bloqueadas,
            "ids_persona_ingestados": [],
            "aviso": _por_que_no_entro_nada(
                ids_origen, sin_mapear, motivos_sin_mapear, bloqueadas),
        }

    # ── A partir de acá se escribe del lado semántico: solo id_persona ──
    cuestionario_id = semantica.asegurar_cuestionario(
        conn_semantica,
        ref_estudio,
        encuesta["nombre"],
        encuesta.get("fecha_campo"),
        {"panel_id": encuesta.get("panel_id")},
        normalizacion=normalizacion,
    )
    id_por_codigo = semantica.upsert_preguntas(conn_semantica, cuestionario_id, preguntas)
    ids_persona = [mapa[r[0]] for r in largo]
    individuo_por_persona = semantica.asegurar_individuos(conn_semantica, ids_persona)

    # ── Qué hace falta embeber (R-UE.4: un vector por texto distinto) ──
    # El vector vive en la unidad de evidencia de cada texto. Lo que ya
    # tiene unidad —en esta ola, en otra, o porque otra persona dio la misma
    # respuesta— no se manda al proveedor; lo nuevo se embebe **una vez por
    # texto**, aunque lleguen mil copias en la misma carga. Re-ingestar una
    # ola sin cambios no embebe nada, como antes (P1).
    #
    # Y sub-lote a sub-lote (R-ASYNC.2.b): `escribir_respuestas` embebe un
    # sub-lote de textos nuevos, lo guarda como unidades y lo suelta antes de
    # pedir el siguiente. Con 200.000 respuestas, embeber todo antes de
    # escribir eran varios GB contra el 1 GiB de la función. La comprobación
    # de la dimensión también va ahí, antes de mandar nada a pagar.
    respuestas = [
        {
            "individuo_id": individuo_por_persona[mapa[id_origen]],
            "pregunta_id": id_por_codigo[codigo],
            "valor_texto": etiqueta,
            "texto_embebido": texto,
            "hash_texto": semantica.hash_texto(texto),
            # R-EU.3 — qué carga la escribió: la última gana, y borrar una
            # carga borra solo lo suyo (R-EU.10).
            "carga_id": (encuesta or {}).get("carga_id"),
        }
        for id_origen, codigo, etiqueta, texto in largo
    ]
    escritura = semantica.escribir_respuestas(conn_semantica, respuestas, proveedor)
    escritas = escritura["escritas"]

    extra = {}
    if con_respuestas:
        extra["respuestas_escritas_detalle"] = [
            (mapa[id_origen], codigo, etiqueta)
            for id_origen, codigo, etiqueta, _texto in largo]

    return {
        **extra,
        **_descartadas(descartes),
        "ref_estudio": ref_estudio,
        "respuestas_escritas": escritas,
        "personas": len(individuo_por_persona),
        "preguntas": len(id_por_codigo),
        # R-UE — `embebidas` cuenta **textos** mandados al proveedor (una
        # unidad nueva cada uno); `reutilizadas`, respuestas que apuntaron a
        # una unidad que ya existía y no costaron nada.
        "embebidas": escritura["textos_embebidos"],
        "reutilizadas": escritura["respuestas_reutilizadas"],
        "sin_mapear": sin_mapear,
        "sin_mapear_detalle": detalle_sin_mapear,
        "sin_consentimiento": bloqueadas,
        # Quiénes quedaron efectivamente ingestados —mapeados y con
        # `uso_semantico` vigente—. Lo necesita la bóveda para incorporarlos
        # al panel y registrarles la participación: son `id_persona` y nada
        # más, así que no es PII cruzando de vuelta.
        "ids_persona_ingestados": list(dict.fromkeys(ids_persona)),
    }


def leer_excel_ancho(ruta_o_stream, hoja=None):
    """Lee un export ancho (.xlsx) a `[{encabezado: valor}]`.

    La primera fila son los encabezados = `codigo` de cada pregunta.
    """
    import openpyxl  # import diferido: solo hace falta al cargar archivos

    libro = openpyxl.load_workbook(ruta_o_stream, read_only=True, data_only=True)
    hoja_activa = libro[hoja] if hoja else libro.worksheets[0]
    iterador = hoja_activa.iter_rows(values_only=True)
    encabezados = [str(c).strip() if c is not None else "" for c in next(iterador)]
    filas = []
    for valores in iterador:
        fila = {
            encabezado: valor
            for encabezado, valor in zip(encabezados, valores)
            if encabezado
        }
        if any(v is not None and str(v).strip() != "" for v in fila.values()):
            filas.append(fila)
    return filas
