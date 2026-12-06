"""R2.4 — Consulta puramente demográfica, resuelta entera en la bóveda.

Los atributos demográficos son autoritativos en la bóveda (CLAUDE.md): sexo,
localidad y la fecha de nacimiento de la que sale el tramo etario. El store
semántico no tiene ninguno de los tres, y no debe tenerlos: duplicarlos ahí
sería PII del otro lado del muro.

De eso se sigue lo que este módulo garantiza: una consulta que solo pide
demografía **no abre conexión al store semántico**. Es verificable, y hay una
prueba automatizada que lo verifica —`contexto.Contexto` abre el store
semántico en forma perezosa, así que basta comprobar que la propiedad nunca
se tocó.

Las dimensiones y los operadores están en listas blancas y los valores van
como parámetros: nada de lo que escribe el usuario se interpola en el SQL.
"""

from . import atributos, consentimiento, db
from .errores import DatosInvalidos

# ── R3.14 · Las dimensiones salen del catálogo ───────────────────────
#
# Hasta R3.14 esta lista era fija y con ella la de segmentadores posibles de
# todo el sistema. Ahora es el catálogo de `atributo_demografico` el que dice
# qué se puede filtrar, y `sexo`, `localidad`, `tramo_etario` y `edad` viven
# ahí como cualquier otro: mismas claves de siempre, mismo mecanismo.
#
# Esta constante queda como **respaldo para cuando no hay conexión**: validar
# la forma de un criterio sin tocar la base (por ejemplo al normalizar una
# definición guardada antes de ejecutarla). Con `conn` a mano se usa el
# catálogo, que es la fuente de verdad.
DIMENSIONES_BASE = ("sexo", "localidad", "tramo_etario", "edad")

# Retrocompatibilidad: había código y pruebas que leían estas dos. Siguen
# nombrando el núcleo, que es lo que siempre existe.
DIMENSIONES = {d: d for d in DIMENSIONES_BASE}
DIMENSIONES_CATEGORICAS = ("sexo", "tramo_etario", "localidad")

OPERADORES = {
    "eq": "=", "ne": "<>", "lt": "<", "lte": "<=", "gt": ">", "gte": ">=",
}
OPERADORES_LISTA = {"in", "not_in"}
OPERADORES_TEXTO = {"contiene"}

# R-TEM.6 — «panelistas con información sobre *telefonía móvil*». No es un
# atributo del catálogo (no tiene categorías ni cuota): es un hecho derivado
# de qué respondió cada persona (`persona_tematica`). Se filtra con `eq` o
# `in` sobre el nombre de la temática; la clave está reservada en
# `atributos.CLAVES_RESERVADAS`. Filtrar por una especial exige permiso, y
# eso lo controla la ruta (`tematicas.exigir_permiso_para_criterios`).
DIMENSION_TEMATICA = "tematica"
# R-TEM.12 — un área entera: atajo de un criterio de temática con `areas`.
DIMENSION_AREA_TEMATICA = "area_tematica"
OPERADORES_TEMATICA = {"eq", "in"}

# R-CLI.3 (D80) — «panelistas que participaron (o no) en estudios para *X*».
# Sale de `v_persona_cliente` (los clientes de las cargas de cada persona).
# `in` incluye; `not_in` excluye, y acá sí niega el `exists` entero: no
# haber participado para X es exactamente no tener ese vínculo, a
# diferencia de un atributo, donde no tener el dato no es «otra categoría».
DIMENSION_CLIENTE = "cliente"
OPERADORES_CLIENTE = {"in", "not_in"}

# R-AU.1 (D90) — «está en la audiencia de la encuesta X» o «respondió la
# encuesta X», para incluir o excluir. Se resuelve en la bóveda, sobre
# `participacion`, como los demás criterios: «audiencia» es `convocado` (la
# audiencia de una encuesta, D81) y «respondió» es `respondio`. Es lo que deja
# agregar audiencia desde una consulta sin volver a traer a quien ya estaba,
# o excluir a quien participó en la ola anterior.
DIMENSION_ENCUESTA = "encuesta"
AUDIENCIA, RESPONDIO = "audiencia", "respondio"
RELACIONES_ENCUESTA = {AUDIENCIA: "está en la audiencia de", RESPONDIO: "respondió"}

# R-PAR.1 (D96) — la historia de participación: «convocado» o «respondió»
# en una ventana de tiempo, con sí o no. Se resuelve en la bóveda, sobre
# `participacion`, sin tocar el store semántico.
#
# * **convocado** mira `convocado_en`, **sin** exigir `convocado`: quien entró
#   por una carga también cuenta (decisión de la spec: para cuidar la fatiga,
#   haber respondido un archivo es haber sido molestado).
# * **respondió** mira `respondio` en una encuesta cuya **fecha de campo** cae
#   en la ventana (por eso la fecha de campo pasó a ser obligatoria, R-PAR.2).
#
# La ventana: últimos N meses, entre dos fechas, o alguna vez. Y (P1) cuántas
# veces: «al menos N» con sí, «menos de N» con no. Con N = 1 es el `exists`.
DIMENSION_PARTICIPACION = "participacion"
CONVOCADO, RESPONDIO_EN = "convocado", "respondio"
RELACIONES_PARTICIPACION = {CONVOCADO: "convocado", RESPONDIO_EN: "respondió"}
VENTANA_MESES, VENTANA_ENTRE, VENTANA_SIEMPRE = "meses", "entre", "siempre"
VENTANAS = (VENTANA_MESES, VENTANA_ENTRE, VENTANA_SIEMPRE)

# Qué dimensiones se comparan como número y no como texto. `edad` siempre lo
# es; cualquier atributo `numerico` del catálogo también.
NUMERICAS = {"edad"}


def catalogo(conn, solo_activos=True):
    """`{clave: atributo}` del catálogo, que es lo que se puede filtrar."""
    return atributos.mapa_por_clave(conn, solo_activos=solo_activos)


def dimensiones_validas(conn=None):
    """Las claves filtrables. Con `conn`, las del catálogo; sin él, el núcleo."""
    if conn is None:
        return set(DIMENSIONES_BASE)
    return set(catalogo(conn)) | set(DIMENSIONES_BASE)


def categoricas(conn=None):
    """Las que sirven para armar una composición o una cuota: las que tienen
    categorías canónicas. `edad` no está: es numérica, y una cuota sobre un
    número continuo no es una cuota."""
    if conn is None:
        return list(DIMENSIONES_CATEGORICAS)
    del_catalogo = [
        a["clave"] for a in atributos.listar(conn, solo_activos=True)
        if a["tipo"] == "categorico" or a["clave"] == "tramo_etario"
    ]
    # El orden del catálogo manda; el núcleo queda primero si está.
    return del_catalogo or list(DIMENSIONES_CATEGORICAS)


def _es_numerica(dimension, catalogo_por_clave=None):
    if dimension in NUMERICAS:
        return True
    entrada = (catalogo_por_clave or {}).get(dimension)
    return bool(entrada) and entrada["tipo"] == "numerico"


def normalizar_criterio(crudo, dimensiones=None, catalogo_por_clave=None):
    """Valida un criterio demográfico y lo deja en forma canónica.

    `dimensiones` es el conjunto de claves admitidas. Quien tiene conexión lo
    pasa desde el catálogo; sin él se valida contra el núcleo, que es lo que
    siempre existe.
    """
    if not isinstance(crudo, dict):
        raise DatosInvalidos(f"Criterio demográfico mal formado: {crudo!r}.")
    dimension = (crudo.get("dimension") or "").strip().lower()
    if dimension in (DIMENSION_TEMATICA, DIMENSION_AREA_TEMATICA):
        return _criterio_tematica(crudo)
    if dimension == DIMENSION_CLIENTE:
        return _criterio_cliente(crudo)
    if dimension == DIMENSION_ENCUESTA:
        return _criterio_encuesta(crudo)
    if dimension == DIMENSION_PARTICIPACION:
        return _criterio_participacion(crudo)
    validas = (set(dimensiones) if dimensiones else set(DIMENSIONES_BASE)) \
        | {DIMENSION_TEMATICA, DIMENSION_AREA_TEMATICA, DIMENSION_CLIENTE}
    if dimension not in validas:
        raise DatosInvalidos(
            f"Dimensión demográfica desconocida: {dimension!r}.",
            {"dimensiones_validas": sorted(validas)},
        )
    operador = (crudo.get("operador") or "eq").strip().lower()
    if operador not in OPERADORES and operador not in OPERADORES_LISTA \
            and operador not in OPERADORES_TEXTO:
        raise DatosInvalidos(
            f"Operador desconocido: {operador!r}.",
            {"operadores_validos": sorted(
                set(OPERADORES) | OPERADORES_LISTA | OPERADORES_TEXTO
            )},
        )
    valor = crudo.get("valor")
    if operador in OPERADORES_LISTA:
        valor = list(valor or [])
        if not valor:
            raise DatosInvalidos(
                f"El operador «{operador}» sobre {dimension} necesita al menos un valor."
            )
    elif valor is None or (isinstance(valor, str) and not valor.strip()):
        raise DatosInvalidos(f"Falta el valor del criterio sobre {dimension}.")

    if _es_numerica(dimension, catalogo_por_clave):
        try:
            valor = [int(v) for v in valor] if isinstance(valor, list) else int(valor)
        except (TypeError, ValueError):
            raise DatosInvalidos(f"«{dimension}» espera un número, llegó {valor!r}.")

    return {
        "tipo": "demografico",
        "dimension": dimension,
        "operador": operador,
        "valor": valor,
        # Un criterio demográfico es duro por definición: filtra, no ordena.
        # Se acepta el campo para que el cuerpo de la consulta sea uniforme,
        # pero no se puede ablandar.
        "duro": True,
        "etiqueta": crudo.get("etiqueta") or f"{dimension} {operador} {valor}",
    }


def _criterio_tematica(crudo):
    """R-TEM.6 y R-TEM.12 — un criterio de temática, en forma canónica.

    `valor` lleva temáticas **por id** (lo que manda la pantalla desde
    R-TEM.7: renombrar no rompe el filtro) o por nombre (las consultas
    guardadas antes de las áreas); `areas`, áreas enteras por id. Tener
    cualquiera alcanza. `dimension: area_tematica` es el atajo de un criterio
    con solo áreas.

    `incluir_especiales` no lo decide quien manda el cuerpo: lo fija la ruta
    según el rol (`tematicas.exigir_permiso_para_criterios`). Sin él, el
    filtro no alcanza temáticas especiales.
    """
    from . import tematicas

    operador = (crudo.get("operador") or "eq").strip().lower()
    if operador not in OPERADORES_TEMATICA:
        raise DatosInvalidos(
            f"Sobre una temática se puede filtrar con {sorted(OPERADORES_TEMATICA)}, "
            f"no con {operador!r}: «tiene información sobre…».")
    if str(crudo.get("dimension")).strip().lower() == DIMENSION_AREA_TEMATICA:
        valores, areas = [], crudo.get("valor")
    else:
        valores, areas = crudo.get("valor"), crudo.get("areas")
    ids, nombres = tematicas._separar(valores if valores is not None else [])
    area_ids, _ = tematicas._separar(areas or [])
    if not ids and not nombres and not area_ids:
        raise DatosInvalidos("Falta la temática o el área del criterio.")
    valor = list(dict.fromkeys(ids)) + list(dict.fromkeys(nombres))
    criterio = {
        "tipo": "demografico",
        "dimension": DIMENSION_TEMATICA,
        "operador": "in" if len(valor) + len(area_ids) > 1 or operador == "in" else "eq",
        "valor": valor if len(valor) != 1 or area_ids or operador == "in" else valor[0],
        "duro": True,
        "incluir_especiales": crudo.get("incluir_especiales") is True,
        "etiqueta": crudo.get("etiqueta")
                    or f"Con información sobre {' o '.join(str(v) for v in valor + area_ids)}",
    }
    if area_ids:
        criterio["areas"] = list(dict.fromkeys(area_ids))
    return criterio


def _criterio_cliente(crudo):
    """R-CLI.3 — un criterio de cliente: `in` (participó en estudios para
    alguno de esos clientes) o `not_in` (para ninguno). `valor` lleva
    clientes por id (lo que manda la pantalla) o por nombre."""
    from . import clientes

    operador = (crudo.get("operador") or "in").strip().lower()
    if operador in ("eq", "incluir"):
        operador = "in"
    if operador in ("ne", "excluir"):
        operador = "not_in"
    if operador not in OPERADORES_CLIENTE:
        raise DatosInvalidos(
            f"Sobre un cliente se filtra incluyendo (`in`) o excluyendo "
            f"(`not_in`), no con {operador!r}.")
    valores = crudo.get("valor")
    valores = valores if isinstance(valores, list) else [valores]
    ids, nombres = clientes.separar(valores)
    if not ids and not nombres:
        raise DatosInvalidos("Falta el cliente del criterio.")
    valor = list(dict.fromkeys(ids)) + list(dict.fromkeys(nombres))
    que = " o ".join(str(v) for v in valor)
    return {
        "tipo": "demografico",
        "dimension": DIMENSION_CLIENTE,
        "operador": operador,
        "valor": valor,
        "duro": True,
        "etiqueta": crudo.get("etiqueta") or (
            f"Participó en estudios para {que}" if operador == "in"
            else f"No participó en estudios para {que}"),
    }


def _criterio_encuesta(crudo):
    """R-AU.1 — `{dimension: encuesta, valor: <encuesta_id>, relacion:
    audiencia | respondio, operador: in | not_in}`. `in` incluye a quienes
    tienen esa relación con la encuesta; `not_in` los excluye (y ahí sí se
    niega el `exists` entero: no estar en la audiencia es no tener esa fila)."""
    operador = (crudo.get("operador") or "in").strip().lower()
    operador = {"eq": "in", "incluir": "in", "ne": "not_in", "excluir": "not_in"}.get(
        operador, operador)
    if operador not in ("in", "not_in"):
        raise DatosInvalidos(
            f"Sobre una encuesta se filtra incluyendo (`in`) o excluyendo "
            f"(`not_in`), no con {operador!r}.")
    relacion = (crudo.get("relacion") or AUDIENCIA).strip().lower()
    if relacion not in RELACIONES_ENCUESTA:
        raise DatosInvalidos(f"Relación con la encuesta desconocida: {relacion!r}.",
                             {"relaciones": list(RELACIONES_ENCUESTA)})
    valor = crudo.get("valor")
    if isinstance(valor, list):
        valor = valor[0] if len(valor) == 1 else None
    try:
        encuesta_id = int(valor)
    except (TypeError, ValueError):
        raise DatosInvalidos("Falta la encuesta del criterio (su id).") from None
    que = RELACIONES_ENCUESTA[relacion]
    return {
        "tipo": "demografico",
        "dimension": DIMENSION_ENCUESTA,
        "operador": operador,
        "relacion": relacion,
        "valor": encuesta_id,
        "duro": True,
        "etiqueta": crudo.get("etiqueta") or (
            f"{que.capitalize()} la encuesta {encuesta_id}" if operador == "in"
            else f"No {que} la encuesta {encuesta_id}"),
    }


def _fecha_iso(valor, campo):
    import datetime

    try:
        return datetime.date.fromisoformat(str(valor).strip()[:10]).isoformat()
    except (TypeError, ValueError):
        raise DatosInvalidos(f"La fecha {campo} no es válida: {valor!r}. Usá AAAA-MM-DD.",
                             {"campo": campo}) from None


def _ventana(crudo):
    """`{tipo: meses, meses: N}` | `{tipo: entre, desde, hasta}` |
    `{tipo: siempre}`."""
    crudo = crudo or {}
    if not isinstance(crudo, dict):
        raise DatosInvalidos("La ventana del criterio de participación está mal formada.")
    tipo = (crudo.get("tipo") or VENTANA_SIEMPRE).strip().lower()
    if tipo not in VENTANAS:
        raise DatosInvalidos(f"Ventana desconocida: {tipo!r}.", {"ventanas": list(VENTANAS)})
    if tipo == VENTANA_MESES:
        try:
            meses = int(crudo.get("meses"))
        except (TypeError, ValueError):
            raise DatosInvalidos("Indicá cuántos meses abarca la ventana.") from None
        if not 1 <= meses <= 240:
            raise DatosInvalidos("La ventana tiene que ser de 1 a 240 meses.")
        return {"tipo": tipo, "meses": meses}
    if tipo == VENTANA_ENTRE:
        desde, hasta = (_fecha_iso(crudo.get("desde"), "desde"),
                        _fecha_iso(crudo.get("hasta"), "hasta"))
        if desde > hasta:
            raise DatosInvalidos("La fecha «desde» es posterior a «hasta».")
        return {"tipo": tipo, "desde": desde, "hasta": hasta}
    return {"tipo": VENTANA_SIEMPRE}


def _texto_de_ventana(ventana):
    if ventana["tipo"] == VENTANA_MESES:
        return f"en los últimos {ventana['meses']} meses"
    if ventana["tipo"] == VENTANA_ENTRE:
        return f"entre el {ventana['desde']} y el {ventana['hasta']}"
    return "alguna vez"


def _criterio_participacion(crudo):
    """R-PAR.1 — `{dimension: participacion, relacion: convocado |
    respondio, operador: in (sí) | not_in (no), ventana, veces?}`."""
    operador = (crudo.get("operador") or "in").strip().lower()
    operador = {"eq": "in", "si": "in", "sí": "in", "incluir": "in",
                "ne": "not_in", "no": "not_in", "excluir": "not_in"}.get(operador, operador)
    if operador not in ("in", "not_in"):
        raise DatosInvalidos(f"Sobre la participación se filtra con sí o no, no con {operador!r}.")
    relacion = (crudo.get("relacion") or CONVOCADO).strip().lower()
    if relacion not in RELACIONES_PARTICIPACION:
        raise DatosInvalidos(f"Relación desconocida: {relacion!r}.",
                             {"relaciones": list(RELACIONES_PARTICIPACION)})
    ventana = _ventana(crudo.get("ventana"))
    try:
        veces = 1 if crudo.get("veces") in (None, "") else int(crudo.get("veces"))
    except (TypeError, ValueError):
        raise DatosInvalidos("«Veces» tiene que ser un número entero.") from None
    if veces < 1:
        raise DatosInvalidos("«Veces» tiene que ser al menos 1.")
    que = RELACIONES_PARTICIPACION[relacion]
    cuando = _texto_de_ventana(ventana)
    if veces == 1:
        etiqueta = (f"{que.capitalize()} {cuando}" if operador == "in"
                    else ("Nunca " + que if ventana["tipo"] == VENTANA_SIEMPRE
                          else f"No {que} {cuando}"))
    else:
        etiqueta = (f"{que.capitalize()} al menos {veces} veces {cuando}" if operador == "in"
                    else f"{que.capitalize()} menos de {veces} veces {cuando}")
    return {
        "tipo": "demografico",
        "dimension": DIMENSION_PARTICIPACION,
        "operador": operador,
        "relacion": relacion,
        "ventana": ventana,
        "veces": veces,
        "duro": True,
        "etiqueta": crudo.get("etiqueta") or etiqueta,
    }


def _condicion_participacion(criterio, alias):
    """El fragmento SQL de un criterio de participación, sin interpolar
    valores: cuenta las participaciones en la ventana y compara con `veces`."""
    ventana = criterio.get("ventana") or {"tipo": VENTANA_SIEMPRE}
    if criterio.get("relacion") == RESPONDIO_EN:
        desde_sql = ("from participacion pa join encuesta e on e.id = pa.encuesta_id "
                     f"where pa.id_persona = {alias}.id_persona and pa.respondio")
        columna = "e.fecha_campo"
    else:
        desde_sql = f"from participacion pa where pa.id_persona = {alias}.id_persona"
        columna = "pa.convocado_en::date"
    parametros = []
    if ventana["tipo"] == VENTANA_MESES:
        desde_sql += f" and {columna} >= (current_date - make_interval(months => %s))"
        parametros.append(int(ventana["meses"]))
    elif ventana["tipo"] == VENTANA_ENTRE:
        desde_sql += f" and {columna} between %s::date and %s::date"
        parametros.extend([ventana["desde"], ventana["hasta"]])
    comparacion = ">=" if criterio["operador"] == "in" else "<"
    parametros.append(int(criterio.get("veces") or 1))
    return f"(select count(*) {desde_sql}) {comparacion} %s", parametros


def condiciones(criterios, alias="p", catalogo_por_clave=None, momento=None):
    """`[criterio]` → `(fragmentos_sql, parametros)`. Sin interpolar valores.

    R3.14 — cada criterio se resuelve contra `f_atributo_persona`, que es el
    único lugar donde vive el valor efectivo de un atributo. Un filtro por
    `sexo` y uno por `nivel_educativo` se arman igual: no hay camino aparte
    para los segmentadores «de fábrica».

    Una persona **sin valor** para el atributo no tiene fila, así que no entra
    en ningún filtro positivo. Es lo que hace que «sin dato» no se cuele como
    una categoría más.

    R4.1.a — con `momento`, el filtro se resuelve con los valores vigentes en
    esa fecha: «quiénes vivían en Salto cuando salimos a campo» deja de ser la
    misma pregunta que «quiénes viven en Salto hoy». Sin `momento`, idéntico
    a antes.
    """
    fragmentos, parametros = [], []
    de_atributo = []   # (dimension, interno, argumentos): se resuelven juntos al final
    for criterio in criterios:
        dimension = criterio["dimension"]
        if dimension == DIMENSION_TEMATICA:
            # Tiene alguna de las temáticas (o de las de esas áreas) en
            # **alguna** de sus cargas. Por id; los nombres son de las
            # consultas guardadas antes de R-TEM.7. La marca especial es la
            # efectiva (`v_tematica`): sin permiso, un área que no es
            # especial no alcanza a quien solo tiene una especial de ella.
            from . import tematicas

            ids, nombres = tematicas._separar(criterio["valor"])
            fragmentos.append(
                f"exists (select 1 from persona_tematica pt "
                f"join v_tematica t on t.id = pt.tematica_id "
                f"where pt.id_persona = {alias}.id_persona "
                f"and (t.id = any(%s::bigint[]) or t.nombre = any(%s::text[]) "
                f"or t.area_id = any(%s::bigint[])) "
                f"and (%s or not t.es_especial))")
            parametros.extend([ids, nombres, list(criterio.get("areas") or []),
                               bool(criterio.get("incluir_especiales"))])
            continue
        if dimension == DIMENSION_PARTICIPACION:
            fragmento, argumentos = _condicion_participacion(criterio, alias)
            fragmentos.append(fragmento)
            parametros.extend(argumentos)
            continue
        if dimension == DIMENSION_ENCUESTA:
            negado = "not " if criterio["operador"] == "not_in" else ""
            columna = "pa.respondio" if criterio.get("relacion") == RESPONDIO \
                else "pa.convocado"
            fragmentos.append(
                f"{negado}exists (select 1 from participacion pa "
                f"where pa.id_persona = {alias}.id_persona "
                f"and pa.encuesta_id = %s and {columna})")
            parametros.append(int(criterio["valor"]))
            continue
        if dimension == DIMENSION_CLIENTE:
            from . import clientes

            ids, nombres = clientes.separar(criterio["valor"])
            negado = "not " if criterio["operador"] == "not_in" else ""
            fragmentos.append(
                f"{negado}exists (select 1 from v_persona_cliente vc "
                f"where vc.id_persona = {alias}.id_persona "
                f"and (vc.cliente_id = any(%s::bigint[]) "
                f"or vc.cliente = any(%s::text[])))")
            parametros.extend([ids, nombres])
            continue
        numerica = _es_numerica(dimension, catalogo_por_clave)
        columna = "va.valor_num" if numerica else "va.valor"
        operador, valor = criterio["operador"], criterio["valor"]

        # Todos los operadores van **dentro** del exists, incluidos `ne` y
        # `not_in`. Negar el exists entero diría otra cosa: «quien no tiene F»
        # incluye a quien no tiene sexo cargado, y quien no tiene el dato no
        # es «de otra categoría», es un desconocido. Adentro, en cambio, hace
        # falta tener el valor y que sea distinto. Es también la semántica que
        # tenía el filtro sobre `v_demografia` antes de R3.14, donde un NULL
        # no pasaba ninguna comparación.
        if operador in OPERADORES_LISTA:
            tipo = "numeric[]" if numerica else "text[]"
            negado = "not " if operador == "not_in" else ""
            interno = f"{negado}({columna} = any(%s::{tipo}))"
            argumentos = [list(valor)]
        elif operador in OPERADORES_TEXTO:
            interno = "va.valor ilike %s"
            argumentos = [f"%{valor}%"]
        else:
            interno = f"{columna} {OPERADORES[operador]} %s"
            argumentos = [valor]
        de_atributo.append((dimension, interno, argumentos))

    if de_atributo:
        fragmento, argumentos = _condicion_atributos(de_atributo, alias, momento)
        fragmentos.append(fragmento)
        parametros.extend(argumentos)
    return fragmentos, parametros


def _condicion_atributos(de_atributo, alias, momento):
    """D106 · R-LEN.2 — todos los criterios de atributo en **una** pasada.

    Cada criterio era un `exists (select … from f_atributo_persona(…) va
    where va.id_persona = p.id_persona …)`. La función es `security definer`
    desde la `0014`, y Postgres **no expande en línea** una función así: el
    planificador la ve como una caja que devuelve 1.000 filas, estima que el
    filtro deja una y arma un *nested loop* que vuelve a recorrer el
    resultado entero de la función **por cada persona**. Con 5.000 personas
    eran 10 segundos por criterio, y la composición repetía el segmento seis
    veces.

    Acá la función se lee una vez, se agrupa por persona y cada criterio es
    un `bool_or`: «tiene **alguna** fila del atributo que cumple», que es
    exactamente lo que decía el `exists`. Lo que no cambia:

    * los operadores siguen **adentro** (`ne` y `not_in` exigen tener el
      valor y que sea distinto: quien no tiene el dato no entra);
    * un valor nulo no cumple ninguna comparación (`bool_or` ignora los
      nulos, y un `having` nulo descarta);
    * la precedencia de la edad y el tramo sigue siendo la de
      `f_atributo_persona`, la única implementación.

    No vuelvan a un `exists` correlacionado contra la función: una prueba
    mira que el plan la recorra una sola vez.
    """
    condiciones_sql, argumentos = [], []
    for dimension, interno, valores in de_atributo:
        condiciones_sql.append(f"bool_or(va.atributo = %s and {interno})")
        argumentos.append(dimension)
        argumentos.extend(valores)
    fragmento = (
        f"{alias}.id_persona in ("
        f"select va.id_persona "
        f"from f_atributo_persona(coalesce(%s::timestamptz, now())) va "
        f"where va.atributo = any(%s::text[]) "
        f"group by va.id_persona "
        f"having {' and '.join(condiciones_sql)})"
    )
    dimensiones = list(dict.fromkeys(d for d, _, _ in de_atributo))
    return fragmento, [momento, dimensiones] + argumentos


def _sql_segmento(criterios, panel_id=None, finalidad=None, solo_ids=True,
                  ids_persona=None, catalogo_por_clave=None):
    """Arma el SELECT del segmento. Todo pasa en la bóveda."""
    seleccion = "p.id_persona" if solo_ids else (
        "p.id_persona, p.nombre, p.email, d.sexo, d.localidad, d.tramo_etario, d.edad"
    )
    donde, parametros = condiciones(
        criterios or [], catalogo_por_clave=catalogo_por_clave)

    if panel_id is not None:
        donde.append(
            "exists (select 1 from membresia m where m.id_persona = p.id_persona "
            "and m.panel_id = %s and m.estado = 'activo')"
        )
        parametros.append(panel_id)

    if ids_persona is not None:
        # Restricción a un conjunto ya conocido. La usa la estrategia
        # «semántico primero»: el recall trajo estas personas y hay que
        # preguntarle a la bóveda cuáles de ellas pasan el gate y el segmento.
        donde.append("p.id_persona = any(%s::uuid[])")
        parametros.append([str(i) for i in ids_persona])

    if finalidad:
        consentimiento._validar_finalidad(finalidad)
        donde.append(
            "exists (select 1 from consentimiento c where c.id_persona = p.id_persona "
            "and c.finalidad = %s and c.estado = 'vigente')"
        )
        parametros.append(finalidad)

    sql = (
        f"select {seleccion}\n"
        "  from persona p\n"
        "  left join v_demografia d on d.id_persona = p.id_persona\n"
    )
    if donde:
        sql += " where " + "\n   and ".join(donde) + "\n"
    return sql, parametros


# R-ALE.1 (D89) — el orden del sorteo. `md5(id_persona || semilla)` y no
# `random()`: con la misma semilla y los mismos datos la selección es
# idéntica (se puede rehacer y auditar) y la paginación es estable (con
# `random()` cada página saldría de un sorteo distinto). El desempate por
# `id_persona` es solo para que el orden sea total. `consultas.orden_de_sorteo`
# es la misma cuenta en Python, para el modo aleatorio semántico.
ORDEN_DE_SORTEO = "md5(p.id_persona::text || %s), p.id_persona"


def ids_del_segmento(conn, criterios, panel_id=None, finalidad=None, limite=None,
                     ids_persona=None, semilla=None):
    """Los `id_persona` que cumplen el segmento. Es el lado «bóveda» del
    puente entre stores: lo único que se le pasa al store semántico.

    `ids_persona` acota la pregunta a un conjunto ya conocido, que es lo que
    hace falta cuando el recall corrió primero.

    Con `semilla`, en el orden del sorteo (R-ALE): `limite` toma las primeras
    del sorteo, no las primeras de la tabla.
    """
    if ids_persona is not None and not ids_persona:
        return []
    sql, parametros = _sql_segmento(
        criterios, panel_id, finalidad, solo_ids=True, ids_persona=ids_persona,
        catalogo_por_clave=catalogo(conn),
    )
    if semilla:
        sql += f" order by {ORDEN_DE_SORTEO}"
        parametros.append(semilla)
    if limite:
        sql += " limit %s"
        parametros.append(limite)
    return [str(f["id_persona"]) for f in db.todas(conn, sql, tuple(parametros))]


def contar_segmento(conn, criterios, panel_id=None, finalidad=None):
    """Cuántas personas caen en el segmento. La usa el motor de consultas
    para elegir la estrategia de puente: cuál de los dos lados es más
    selectivo."""
    sql, parametros = _sql_segmento(
        criterios, panel_id, finalidad, solo_ids=True,
        catalogo_por_clave=catalogo(conn))
    fila = db.una(
        conn, f"select count(*)::int as n from ({sql}) as seg", tuple(parametros)
    )
    return fila["n"]


def ids_ordenados(conn, criterios, panel_id=None, finalidad=None, semilla=None):
    """D106 · R-LEN.2 — el segmento entero, **una sola vez** y ya ordenado:
    por el sorteo con `semilla`, por nombre sin ella. De acá salen el total,
    la página y el segmento que se guarda con la ejecución."""
    sql, parametros = _sql_segmento(criterios, panel_id, finalidad, solo_ids=True,
                                    catalogo_por_clave=catalogo(conn))
    if semilla:
        sql += f" order by {ORDEN_DE_SORTEO}"
        parametros.append(semilla)
    else:
        sql += " order by p.nombre nulls last, p.id_persona"
    return [str(f["id_persona"]) for f in db.todas(conn, sql, tuple(parametros))]


def datos_de(conn, ids):
    """Nombre, correo y demografía de unas personas, en el orden de `ids`.
    Es la página que se muestra: no vuelve a evaluar el segmento."""
    if not ids:
        return []
    filas = db.todas(conn, """
        select p.id_persona, p.nombre, p.email, d.sexo, d.localidad, d.tramo_etario, d.edad
          from persona p
          left join v_demografia d on d.id_persona = p.id_persona
         where p.id_persona = any(%s::uuid[])""", ([str(i) for i in ids],))
    por_id = {str(f["id_persona"]): f for f in filas}
    return [por_id[i] for i in ids if i in por_id]


def consultar(conn, criterios, panel_id=None, finalidad=None,
              limite=200, desplazamiento=0, semilla=None, reloj=None):
    """Consulta puramente demográfica. **No toca el store semántico.**

    Devuelve las personas del segmento con sus datos de contacto: es una
    consulta de bóveda, y el operador que la corre está viendo PII. Quien
    llama es responsable de registrar la reidentificación (ver
    `auditoria.registrar_reidentificacion`).

    R-ALE.1 (D89) — con `semilla`, las personas que se muestran son un
    **sorteo** del segmento (`ORDEN_DE_SORTEO`), no las primeras por nombre:
    el nombre está asociado al sexo y a la generación, y ese sesgo pasaba
    directo a la audiencia de una encuesta creada desde el resultado. Sin
    semilla, el orden de siempre (por nombre), para quien lo pida.

    D106 · R-LEN.2 — el segmento se evalúa **una** vez (`ids_ordenados`): el
    total es su largo y la página, una porción. Antes se contaba en una
    sentencia y se paginaba en otra, y las dos recorrían todo. Devuelve
    además `ids_segmento` (todos, en orden) para que quien ejecuta lo guarde
    con la ejecución; quien arma la respuesta lo saca.
    """
    import time

    from . import tiempos

    reloj = reloj or tiempos.Reloj()
    with reloj.etapa("resolver_criterios"):
        por_clave = catalogo(conn)
        criterios = [
            normalizar_criterio(c, dimensiones=set(por_clave) | set(DIMENSIONES_BASE),
                                catalogo_por_clave=por_clave)
            for c in (criterios or [])
        ]
    desde = time.perf_counter()
    todos = ids_ordenados(conn, criterios, panel_id, finalidad, semilla=semilla)
    reloj.marca("segmento_y_sorteo" if semilla else "segmento_por_nombre", desde,
                personas=len(todos))
    pagina = todos[desplazamiento:desplazamiento + limite]
    with reloj.etapa("datos_de_la_pagina", personas=len(pagina)):
        filas = datos_de(conn, pagina)
    return {
        "tipo": "demografica",
        "store": "boveda",
        "abrio_semantica": False,
        "criterios": criterios,
        "panel_id": panel_id,
        "finalidad_exigida": finalidad,
        "total": len(todos),
        "ids_segmento": todos,
        "items": [
            {
                "id_persona": str(f["id_persona"]),
                "nombre": f["nombre"],
                "email": f["email"],
                "sexo": f["sexo"],
                "localidad": f["localidad"],
                "tramo_etario": f["tramo_etario"],
                "edad": f["edad"],
            }
            for f in filas
        ],
    }
