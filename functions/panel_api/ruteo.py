"""Ruteo de la API: Fases 1, 2 y 3.

Las rutas son las del HANDOFF y las del contrato propuesto en
`specs/SPEC_fase2.md` y `specs/SPEC_fase3.md`, con su requisito al lado. El router no sabe nada de
Firebase: recibe método, ruta, cuerpo y actor, y devuelve `(status, dict)`.
Eso lo hace probable sin desplegar nada.
"""

import os
import re

from . import (
    alchemer,
    alchemer_catalogo,
    bandeja_whatsapp,
    canales_carga,
    atributos,
    auditoria,
    bajas,
    desafio,
    diferida,
    calidad,
    calidad_dato,
    cargas,
    cargas_borrado,
    clientes,
    composicion,
    consentimiento,
    consulta_completa,
    consultas,
    costo_consulta,
    correo,
    db,
    encuestas,
    encuestas_borrado,
    esquema,
    ingesta as mod_ingesta,
    mensajes,
    estadisticas,
    inscripciones,
    lista_negra,
    longitudinal,
    muestreo,
    optimizador,
    paneles,
    participacion,
    personas,
    portal,
    preferencias,
    ficha,
    premios,
    puntos,
    reconocimiento,
    reproceso,
    resumen_ingesta,
    revision,
    sav,
    semantica,
    series,
    taxonomia,
    tematicas,
    usuarios,
    verificacion as mod_verificacion,
    verificacion_contacto,
    whatsapp,
)
from .errores import (
    Conflicto, DatosInvalidos, EnvioNoConfigurado, ErrorApi, NoEncontrado)

RUTAS = []


def ruta(metodo, patron, permiso, requisito=None):
    """Registra un handler. `patron` usa <nombre> para los parámetros."""
    expresion = re.compile(
        "^" + re.sub(r"<([a-z_]+)>", r"(?P<\1>[^/]+)", patron) + "$"
    )

    def decorador(funcion):
        funcion.requisito = requisito
        RUTAS.append((metodo.upper(), expresion, permiso, funcion, patron))
        return funcion

    return decorador


def resolver(metodo, camino):
    """Encuentra el handler de una ruta. Devuelve `(handler, permiso, params)`."""
    camino = "/" + camino.strip("/")
    rutas_del_camino = []
    for metodo_ruta, expresion, permiso, funcion, _ in RUTAS:
        match = expresion.match(camino)
        if not match:
            continue
        rutas_del_camino.append(metodo_ruta)
        if metodo_ruta == metodo.upper():
            return funcion, permiso, match.groupdict()
    if rutas_del_camino:
        raise ErrorApi(
            f"Método {metodo} no soportado en {camino}.",
            {"metodos": sorted(set(rutas_del_camino))},
        )
    raise NoEncontrado(f"No existe la ruta {camino}.")


# R3.7 — las únicas rutas sin autenticación. Se enumeran acá, una por una,
# y `main.py` consulta esta lista: así el conjunto de lo público es un dato
# que se puede leer de un vistazo y probar, en vez de una condición
# repartida entre el ruteo y el punto de entrada.
PUBLICAS = frozenset({
    ("GET", "/inscripciones/formulario"),
    ("POST", "/inscripciones"),
    # R4.3 — pedir y comprobar el código de verificación son parte del mismo
    # formulario público: si necesitaran token, la verificación sería
    # imposible desde la landing. Las dos están protegidas por su propio
    # límite de tasa y por el desafío anti-automatización.
    ("POST", "/inscripciones/verificacion"),
    ("POST", "/inscripciones/verificacion/comprobar"),
    # R6.1.a — las tres rutas con las que se entra al portal son públicas
    # por definición: quien las usa todavía no tiene sesión. Su protección
    # no es el token sino el límite de tasa y que la respuesta no revele
    # nada —la misma exista o no el correo, la misma sea cual sea el motivo
    # por el que una credencial no entra—.
    ("POST", "/portal/clave/enlace"),   # «creá» o «recuperá» mi contraseña
    ("POST", "/portal/clave"),          # la fijo con el token del enlace
    ("POST", "/portal/sesion/clave"),   # entro con correo y contraseña
})

# R6.2 — las rutas del portal se autentican contra Firebase Auth pero **no**
# contra el padrón interno: un panelista no es un usuario de la aplicación
# de administración. `main.py` consulta esto para elegir con qué resolución
# de actor entrar, y el prefijo es seguro acá —a diferencia de `PUBLICAS`—
# porque no abre nada: una ruta nueva bajo `/portal/` sigue exigiendo token
# y sigue resolviendo a la persona por su vínculo.
PREFIJO_PORTAL = "/portal/"


def es_del_portal(camino):
    return ("/" + (camino or "").strip("/") + "/").startswith(PREFIJO_PORTAL)


def es_publica(metodo, camino):
    return (metodo.upper(), "/" + (camino or "").strip("/")) in PUBLICAS


def despachar(metodo, camino, cuerpo, consulta, actor, ctx):
    """Ejecuta la ruta. `ctx` trae las conexiones y el proveedor de embeddings."""
    funcion, permiso, params = resolver(metodo, camino)
    if permiso:
        actor.exigir(permiso)
    return funcion(ctx, actor, params, cuerpo or {}, consulta or {})


def _bandera(valor):
    """`?sin_panel=1`, `=true`, `=si`. En la query string todo es texto."""
    return str(valor or "").strip().lower() in ("1", "true", "si", "sí")


def _entero(valor, por_defecto=None):
    try:
        return int(valor)
    except (TypeError, ValueError):
        return por_defecto


def _revision_pedida(cuerpo):
    """¿Esta llamada es la revisión previa (R7.2) y no la ejecución?

    La bandera viaja en el mismo cuerpo y la atiende la misma ruta a
    propósito: el resumen se arma del plan que se va a ejecutar, no de una
    reconstrucción paralela que pueda divergir. Es la única forma de que lo
    que la pantalla muestra sea lo que después pasa.
    """
    return bool((cuerpo or {}).get("solo_revisar"))


def _evidencia_normalizada(cuerpo):
    """La evidencia tal como la va a ver el alta, o `None` si no aplica.

    Se normaliza con la misma función que usa `crear_individuos`, así que el
    resumen muestra los valores afirmativos ya canónicos —los mismos contra
    los que se va a comparar— y no los que se tipearon.
    """
    declarada = (cuerpo or {}).get("evidencia_consentimiento")
    if not declarada:
        return None
    try:
        return sav.normalizar_evidencia(declarada)
    except DatosInvalidos:
        # En la revisión, una evidencia incompleta no es motivo para no
        # mostrar el resto: el resumen existe para ver qué falta.
        return None


def _plan_de(cuerpo, **extra):
    """El mapeo que la pantalla confirmó, listo para congelar (R-ASYNC.1).

    Se arma una sola vez, al confirmar, y las tareas lo usan sin volver a
    interpretarlo. Si cada tarea re-resolviera qué variables son
    demográficas, dos tareas de la misma carga podrían usar mapeos distintos
    y el estudio quedaría con la mitad de las respuestas teniendo una
    pregunta que la otra mitad no.
    """
    cuerpo = cuerpo or {}
    plan = {
        "preguntas": cuerpo.get("preguntas") or [],
        "columna_id": (cuerpo.get("columna_id") or "id_en_origen"),
        "origen": cuerpo.get("origen"),
        "demograficas": cuerpo.get("demograficas"),
        "tipo_identificador": cuerpo.get("tipo_identificador"),
        # El modo y si se declaró la evidencia **no los usa ninguna tarea**:
        # las personas se crean en la ruta, antes de encolar. Se guardan para
        # que después se pueda contestar «¿con qué modo se corrió esta
        # carga?» mirando la carga, y no la memoria de quien la lanzó.
        #
        # Que no estuvieran costó caro: con 1131 filas sin mapear no había
        # forma de distinguir «se eligió el modo equivocado» de «el modo no
        # llegó», y se investigó lo segundo durante un día.
        #
        # De la evidencia va el hecho, no el contenido: qué variable del
        # archivo la lleva es parte del plan de otra cosa, y el plan se
        # devuelve por API.
        "modo": cuerpo.get("modo") or "existen",
        "evidencia_declarada": bool(cuerpo.get("evidencia_consentimiento")),
        # Fase 8 — la configuración de normalización de la carga (la lista de
        # valores de no respuesta con la que se detectó). Las decisiones por
        # pregunta van adentro de cada pregunta.
        "normalizacion": _normalizacion_de(cuerpo),
    }
    plan.update(extra)
    return plan


def _con_constancia_de_dedup(plan, filas):
    """Deja en el plan si la carga crea personas sin clave de dedup.

    La revisión lo advierte y no lo frena (BUG_validacion_dedup_bloquea): hay
    cargas legítimas sin clave. Lo que sí tiene que quedar es la constancia de
    que se continuó igual, y queda en el plan porque el plan se guarda con la
    carga (D56) y es lo que `diferida.estado` devuelve con el resultado. Se
    calcula con la misma función que usa la revisión, así que lo que se
    registra es lo que se advirtió.
    """
    plan["sin_clave_de_dedup"] = resumen_ingesta.sin_clave_de_dedup(plan, filas)
    return plan


def _normalizacion_de(cuerpo):
    """`{valores_no_respuesta: [...]}` si la pantalla la mandó, o `None`."""
    lista = (cuerpo or {}).get("valores_no_respuesta")
    if not lista:
        return None
    return {"valores_no_respuesta": calidad_dato.lista_no_respuesta(lista)}


# ════════════════════════════════════════════════════════════════════
#  Panelistas
# ════════════════════════════════════════════════════════════════════

@ruta("POST", "/panelistas", "enrolar", requisito="R1.1, R1.2, R1.3")
def alta_panelista(ctx, actor, params, cuerpo, consulta):
    resultado = personas.alta(ctx.boveda, cuerpo, actor=actor.uid)
    ctx.boveda.commit()
    return (200 if resultado["estado"] != "revision" else 202), resultado


@ruta("GET", "/panelistas", "leer")
def listar_panelistas(ctx, actor, params, cuerpo, consulta):
    return 200, personas.listar(
        ctx.boveda,
        busqueda=consulta.get("q"),
        panel_id=_entero(consulta.get("panel_id")),
        limite=min(_entero(consulta.get("limite"), 50) or 50, 200),
        desplazamiento=_entero(consulta.get("desde"), 0) or 0,
        # R3.13.e — los que entraron por una carga externa y no son miembros
        # de ningún panel. Sin filtro se mezclan con el resto.
        sin_panel=_bandera(consulta.get("sin_panel")),
        # R-ORG.5 — los que provienen de una carga, creados o reutilizados.
        carga_id=_entero(consulta.get("carga_id")),
        # PEDIDO encuestas sin convocatoria — los que tienen un nombre o un
        # identificador sin letras ni dígitos, para revisarlos.
        identificador_invalido=_bandera(consulta.get("identificador_invalido")),
    )


@ruta("GET", "/panelistas/<id_persona>", "leer")
def ficha_panelista(ctx, actor, params, cuerpo, consulta):
    """Abrir una ficha es ver la PII de una persona identificada: es una
    reidentificación deliberada y queda registrada (P1)."""
    ficha = personas.ficha(ctx.boveda, params["id_persona"])
    # R-TEM.6 — sobre qué temáticas respondió y de qué carga viene cada una.
    # Las especiales, solo con permiso: la ficha ya identifica a la persona.
    ficha["tematicas"] = tematicas.de_persona(
        ctx.boveda, params["id_persona"],
        incluir_especiales=actor.puede("tematicas_especiales"))
    ficha["lista_negra"] = _lista_negra_para(ctx, actor, params["id_persona"])
    # R-CAR.4 — en qué cargas aparece, con sus clientes y lo que respondió
    # en cada una; y si entró por la landing, un alta manual o una encuesta.
    ficha["cargas"] = cargas.cargas_de_persona(
        ctx.boveda, params["id_persona"],
        incluir_especiales=actor.puede("tematicas_especiales"))
    # P1 (D104) — Meta informó que su número actual no tiene WhatsApp: los
    # envíos por WhatsApp la dejan afuera con ese motivo.
    ficha["sin_whatsapp"] = mensajes.sin_whatsapp_de(ctx.boveda, params["id_persona"])
    auditoria.registrar_reidentificacion(
        ctx.boveda, [params["id_persona"]], actor=actor, motivo="ficha",
        contexto={"ruta": "GET /panelistas/{id_persona}"},
    )
    ctx.boveda.commit()
    return 200, ficha


def _fecha_iso(valor):
    """`AAAA-MM-DD` o nada. Lo demás es un error del pedido, no un filtro
    que se ignora en silencio."""
    valor = (valor or "").strip()
    if not valor:
        return None
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", valor):
        raise DatosInvalidos("La fecha va como AAAA-MM-DD.", {"valor": valor})
    return valor


def _id_persona(valor):
    valor = (valor or "").strip()
    if not re.fullmatch(r"[0-9a-fA-F-]{36}", valor):
        raise DatosInvalidos("No es un identificador de persona.")
    return valor


def _lista_negra_para(ctx, actor, id_persona):
    """R-LN.2 — la entrada activa, con el motivo solo para quien puede
    verlo; para el resto, la marca. `None` si no está."""
    entrada = lista_negra.activa_de(ctx.boveda, id_persona)
    if not entrada or actor.puede("ver_lista_negra"):
        return entrada
    return {"en_lista_negra": True}


# ── R-LN · Lista negra ──────────────────────────────────────────────

@ruta("POST", "/panelistas/<id_persona>/lista-negra", "gestionar_lista_negra",
      requisito="R-LN.1, R-LN.2")
def agregar_a_lista_negra(ctx, actor, params, cuerpo, consulta):
    """Agrega a la persona, con el motivo (categoría y detalle de hechos).
    Cancela sus invitaciones pendientes. No se le avisa (R-LN.4)."""
    entrada = lista_negra.agregar(
        ctx.boveda, _id_persona(params["id_persona"]), cuerpo.get("categoria"),
        cuerpo.get("detalle"), actor=actor.email or actor.uid)
    ctx.boveda.commit()
    return 201, entrada


@ruta("POST", "/panelistas/<id_persona>/lista-negra/remocion", "gestionar_lista_negra",
      requisito="R-LN.3")
def sacar_de_lista_negra(ctx, actor, params, cuerpo, consulta):
    """Saca a la persona, con el motivo. La entrada queda en el historial."""
    entrada = lista_negra.sacar(
        ctx.boveda, _id_persona(params["id_persona"]), cuerpo.get("motivo"),
        actor=actor.email or actor.uid)
    ctx.boveda.commit()
    return 200, entrada


@ruta("GET", "/panelistas/<id_persona>/lista-negra", "ver_lista_negra",
      requisito="R-LN.3, R-LN.4")
def historial_de_lista_negra(ctx, actor, params, cuerpo, consulta):
    """Todas las entradas de la persona, activas y removidas. Es lo que
    corresponde entregar en un pedido de acceso (R-LN.4)."""
    return 200, {"items": lista_negra.historial(ctx.boveda, _id_persona(params["id_persona"]))}


@ruta("GET", "/lista-negra", "ver_lista_negra", requisito="R-LN.3")
def listar_lista_negra(ctx, actor, params, cuerpo, consulta):
    """La sección: quiénes están, con su motivo, quién y cuándo. Paginada y
    con búsqueda; `removidas=1` suma las entradas ya cerradas."""
    return 200, {
        **lista_negra.listar(
            ctx.boveda, busqueda=consulta.get("q"),
            limite=min(_entero(consulta.get("limite"), 50), 200),
            desde=_entero(consulta.get("desde"), 0),
            incluir_removidas=_bandera(consulta.get("removidas"))),
        "categorias": [{"clave": k, "etiqueta": v}
                       for k, v in lista_negra.CATEGORIAS.items()],
    }


@ruta("PATCH", "/panelistas/<id_persona>", "enrolar")
def editar_panelista(ctx, actor, params, cuerpo, consulta):
    """Corrige los datos de una persona ya enrolada. Solo los campos que
    vengan en el cuerpo; un valor vacío borra el dato."""
    resultado = personas.editar(
        ctx.boveda, params["id_persona"], cuerpo, actor=actor.uid
    )
    ctx.boveda.commit()
    return 200, resultado


@ruta("POST", "/panelistas/<id_persona>/alias", "enrolar")
def agregar_alias_panelista(ctx, actor, params, cuerpo, consulta):
    resultado = personas.agregar_alias(
        ctx.boveda, params["id_persona"], cuerpo.get("origen"),
        cuerpo.get("id_en_origen"),
    )
    ctx.boveda.commit()
    return 201, resultado


@ruta("DELETE", "/panelistas/<id_persona>/alias/<origen>/<id_en_origen>", "enrolar")
def quitar_alias_panelista(ctx, actor, params, cuerpo, consulta):
    resultado = personas.quitar_alias(
        ctx.boveda, params["id_persona"], params["origen"], params["id_en_origen"]
    )
    ctx.boveda.commit()
    return 200, resultado


# ════════════════════════════════════════════════════════════════════
#  Altas en revisión (dedup ambiguo)
# ════════════════════════════════════════════════════════════════════

@ruta("GET", "/revisiones", "leer", requisito="R1.2")
def listar_revisiones(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": revision.listar(ctx.boveda, consulta.get("estado", "pendiente"))}


@ruta("POST", "/revisiones/<revision_id>/resolver", "resolver_revision", requisito="R1.2")
def resolver_revision(ctx, actor, params, cuerpo, consulta):
    resultado = revision.resolver(
        ctx.boveda,
        _entero(params["revision_id"]),
        cuerpo.get("decision"),
        cuerpo.get("id_persona"),
        actor=actor.uid,
    )
    ctx.boveda.commit()
    return 200, resultado


# ════════════════════════════════════════════════════════════════════
#  Paneles y membresías
# ════════════════════════════════════════════════════════════════════

@ruta("POST", "/paneles", "gestionar_paneles", requisito="R1.4")
def crear_panel(ctx, actor, params, cuerpo, consulta):
    resultado = paneles.crear(ctx.boveda, cuerpo.get("nombre"), cuerpo.get("descripcion"))
    ctx.boveda.commit()
    return 201, resultado


@ruta("GET", "/paneles", "leer")
def listar_paneles(ctx, actor, params, cuerpo, consulta):
    """Los paneles; los archivados, solo con `incluir_archivados=1` (R-EU.8)."""
    return 200, {"items": paneles.listar(
        ctx.boveda, incluir_archivados=_bandera(consulta.get("incluir_archivados")))}


@ruta("GET", "/paneles/<panel_id>", "leer")
def ver_panel(ctx, actor, params, cuerpo, consulta):
    return 200, paneles.obtener(ctx.boveda, _entero(params["panel_id"]))


@ruta("PATCH", "/paneles/<panel_id>", "gestionar_paneles", requisito="R-EU.8")
def cambiar_panel(ctx, actor, params, cuerpo, consulta):
    """Archiva (`estado: archivado`) o reactiva (`estado: activo`) un panel.
    Con encuestas en campo no se archiva: `409 encuestas_en_campo`."""
    resultado = paneles.archivar(
        ctx.boveda, _entero(params["panel_id"]), cuerpo.get("estado", "archivado")
    )
    ctx.boveda.commit()
    return 200, resultado


@ruta("GET", "/paneles/<panel_id>/miembros", "leer", requisito="R1.4")
def listar_miembros(ctx, actor, params, cuerpo, consulta):
    return 200, {
        "items": paneles.listar_miembros(
            ctx.boveda, _entero(params["panel_id"]), consulta.get("estado", "activo")
        )
    }


@ruta("POST", "/paneles/<panel_id>/miembros", "gestionar_paneles", requisito="R1.4")
def agregar_miembros(ctx, actor, params, cuerpo, consulta):
    panel_id = _entero(params["panel_id"])
    ids = cuerpo.get("ids_persona") or (
        [cuerpo["id_persona"]] if cuerpo.get("id_persona") else []
    )
    agregados = [paneles.agregar_miembro(ctx.boveda, panel_id, i) for i in ids]
    ctx.boveda.commit()
    return 200, {"agregados": agregados}


@ruta("DELETE", "/paneles/<panel_id>/miembros/<id_persona>", "gestionar_paneles")
def quitar_miembro(ctx, actor, params, cuerpo, consulta):
    resultado = paneles.dar_de_baja_miembro(
        ctx.boveda, _entero(params["panel_id"]), params["id_persona"]
    )
    ctx.boveda.commit()
    return 200, resultado


# ════════════════════════════════════════════════════════════════════
#  Consentimiento y cumplimiento
# ════════════════════════════════════════════════════════════════════

@ruta("POST", "/consentimientos/<id_persona>", "enrolar", requisito="R1.3")
def otorgar_consentimiento(ctx, actor, params, cuerpo, consulta):
    resultado = consentimiento.otorgar(
        ctx.boveda,
        params["id_persona"],
        cuerpo.get("finalidad"),
        cuerpo.get("version_texto"),
        cuerpo.get("panel_id"),
    )
    ctx.boveda.commit()
    return 201, resultado


@ruta("POST", "/consentimientos/<id_persona>/retiro", "cumplimiento", requisito="R1.3")
def retirar_consentimiento(ctx, actor, params, cuerpo, consulta):
    resultado = bajas.retirar(
        ctx.boveda,
        params["id_persona"],
        cuerpo.get("finalidad", bajas.TODAS),
        actor=actor.uid,
        conn_semantica=ctx.semantica,
    )
    ctx.boveda.commit()
    return 200, resultado


@ruta("GET", "/cumplimiento/pendientes", "cumplimiento")
def pendientes_cumplimiento(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": bajas.pendientes_de_borrado_semantica(ctx.boveda)}


@ruta("GET", "/cumplimiento/borrados", "cumplimiento", requisito="R5.3")
def borrados_sin_confirmar(ctx, actor, params, cuerpo, consulta):
    """Las bajas que algún consumidor todavía no confirmó haber ejecutado.

    Es la vista del DPO, y es distinta de `/cumplimiento/pendientes`: ésa
    mira el store semántico de `paneles`, ésta mira a **todos** los sistemas
    registrados. Una baja abierta hace mucho tiempo no es una tarea atrasada,
    es un incumplimiento.
    """
    items = bajas.sin_confirmar(ctx.boveda)
    return 200, {
        "items": items,
        # El número que el DPO mira primero: hace cuánto está abierta la más
        # vieja. Si sube, hay un consumidor que dejó de confirmar.
        "mas_vieja_dias": max((i["dias_abierto"] for i in items), default=0),
    }


@ruta("POST", "/cumplimiento/reintentar", "cumplimiento")
def reintentar_cumplimiento(ctx, actor, params, cuerpo, consulta):
    resultado = bajas.reintentar_borrado_semantica(ctx.boveda, ctx.semantica)
    ctx.boveda.commit()
    return 200, {"resultados": resultado}


# ════════════════════════════════════════════════════════════════════
#  Encuestas, fielding e ingesta
# ════════════════════════════════════════════════════════════════════

@ruta("POST", "/encuestas", "fieldear", requisito="R1.5, R-EU.2, R-AU.3")
def crear_encuesta(ctx, actor, params, cuerpo, consulta):
    """Abre un estudio con sus datos (R-EU.2): de panel (`panel_id`) o
    independiente (`tipo: independiente`, R-AU.3), que nace **sin audiencia**
    y se completa a mano, desde consultas o con sus cargas. Los datos son los
    mismos que pide la carga; las temáticas se pueden poner a mano (las de IA
    llegan con la primera carga)."""
    cuerpo = cuerpo or {}
    tipo = (cuerpo.get("tipo") or encuestas.DE_PANEL).strip().lower()
    # R-PAR.2 (D96) — la fecha de campo es obligatoria.
    encuestas.exigir_fecha_de_campo(cuerpo.get("fecha_campo"))
    resultado = encuestas.crear(
        ctx.boveda, _entero(cuerpo.get("panel_id")) if tipo == encuestas.DE_PANEL else None,
        cuerpo.get("nombre"), cuerpo.get("fecha_campo"), tipo=tipo,
        origen=encuestas.ORIGEN_MANUAL if tipo == encuestas.INDEPENDIENTE else None,
        publico_objetivo=cuerpo.get("publico_objetivo"),
        descripcion=cuerpo.get("descripcion"), clientes=cuerpo.get("clientes"),
        url_alchemer=cuerpo.get("url_alchemer"),
    )
    if cuerpo.get("tematicas"):
        resultado["tematicas"] = tematicas.guardar_de_encuesta(
            ctx.boveda, resultado["id"], cuerpo.get("tematicas"),
            puede_desmarcar=actor.puede("gestionar_atributos"))
    if cuerpo.get("alchemer_id"):
        # R-ALC.2/3 (D97) — la encuesta elegida de Alchemer: se guarda su id y
        # su cuestionario. Si no captura el parámetro, se avisa y la encuesta
        # se guarda igual.
        resultado["alchemer"] = alchemer.vincular(
            ctx.boveda, resultado["id"], cuerpo["alchemer_id"],
            enlace_id=cuerpo.get("alchemer_enlace_id"))
    ctx.boveda.commit()
    return 201, resultado


@ruta("GET", "/encuestas", "leer", requisito="R-ENC.2")
def listar_encuestas(ctx, actor, params, cuerpo, consulta):
    """El listado, por panel, tipo, estado y cliente (R-ENC.2): los filtros
    se combinan."""
    return 200, {"items": encuestas.listar(
        ctx.boveda, _entero(consulta.get("panel_id")), tipo=consulta.get("tipo") or None,
        estado=consulta.get("estado") or None,
        cliente_id=_entero(consulta.get("cliente_id")))}


@ruta("GET", "/encuestas/<encuesta_id>", "leer", requisito="R-EU.2")
def ver_encuesta(ctx, actor, params, cuerpo, consulta):
    """El estudio con sus datos, clientes, temáticas, cargas y conteos."""
    encuesta_id = _entero(params["encuesta_id"])
    return 200, {**encuestas.obtener(ctx.boveda, encuesta_id, completa=True),
                 # R-ALC.4 (D97) — el cuestionario de Alchemer, si está vinculada.
                 "alchemer": alchemer.de_encuesta(ctx.boveda, encuesta_id)}


@ruta("PATCH", "/encuestas/<encuesta_id>", "fieldear",
      requisito="R1.5, R-EU.2, R-CF.1, R-CF.3")
def cambiar_encuesta(ctx, actor, params, cuerpo, consulta):
    """El estado (`estado`) y/o los datos del estudio (nombre, fecha de
    campo, público objetivo, descripción, clientes)."""
    encuesta_id = _entero(params["encuesta_id"])
    cuerpo = cuerpo or {}
    resultado = None
    aviso_alchemer = vinculo = None
    if cuerpo.get("estado"):
        # R-CF.1 — cualquier transición, registrada con quién la hizo.
        resultado = encuestas.cambiar_estado(ctx.boveda, encuesta_id, cuerpo["estado"],
                                             actor=actor)
        if cuerpo["estado"] == "en_campo":
            # R-ALC.3 (D97) — la verificación del parámetro se repite al salir
            # a campo: la encuesta de Alchemer pudo cambiar.
            aviso_alchemer = alchemer.verificar_para_campo(ctx.boveda, encuesta_id)
    if cuerpo.get("alchemer_id"):
        vinculo = alchemer.vincular(ctx.boveda, encuesta_id, cuerpo["alchemer_id"],
                                    enlace_id=cuerpo.get("alchemer_enlace_id"))
        resultado = resultado or encuestas.obtener(ctx.boveda, encuesta_id)
    datos = {k: v for k, v in cuerpo.items()
             if k not in ("estado", "alchemer_id", "alchemer_enlace_id")}
    if datos:
        resultado = encuestas.editar(
            ctx.boveda, encuesta_id, datos,
            conn_semantica=ctx.semantica if ("fecha_campo" in datos
                                              or "fecha_estudio" in datos) else None)
    if resultado is None:
        raise DatosInvalidos("No hay nada que cambiar.")
    ctx.boveda.commit()
    ctx.semantica.commit()
    if aviso_alchemer:
        resultado = {**resultado, "aviso_alchemer": aviso_alchemer}
    if vinculo:
        resultado = {**resultado, "alchemer": vinculo}
    return 200, resultado


# ════════════════════════════════════════════════════════════════════
#  R-ALC (D97) · Alchemer al crear una encuesta
# ════════════════════════════════════════════════════════════════════

def _con_alchemer(funcion, *args, **kwargs):
    """Sin credenciales es un 409 con su motivo, no un 500."""
    try:
        return funcion(*args, **kwargs)
    except alchemer.SinConfigurar as error:
        raise Conflicto(str(error), {"motivo": "alchemer_sin_configurar"}) from None


@ruta("GET", "/alchemer/encuestas", "fieldear", requisito="R-ALB.2, R-ALC.2")
def buscar_en_alchemer(ctx, actor, params, cuerpo, consulta):
    """D99 · R-ALB.2 — busca en el **catálogo local**, sin llamar a
    Alchemer: al instante e incluyendo las encuestas de las últimas páginas
    de la API. Por defecto las activas; `todas=1`, también las cerradas.
    Trae el estado de la sincronización para mostrar «Actualizado …»."""
    if not alchemer.configurado():
        return 200, {"configurado": False, "items": [], "hay_mas": False,
                     "en_catalogo": 0, "sincronizacion": None,
                     "avisos": [alchemer.AVISO_SIN_CREDENCIALES]}
    salida = alchemer_catalogo.buscar(ctx.boveda, consulta.get("q"),
                                      todas=consulta.get("todas") in ("1", "true", True))
    sincronizacion = alchemer_catalogo.estado(ctx.boveda)
    return 200, {"configurado": True, **salida, "sincronizacion": sincronizacion,
                 "avisos": [] if sincronizacion["en_catalogo"]
                 else [alchemer_catalogo.AVISO_CATALOGO_VACIO]}


@ruta("POST", "/alchemer/resolver", "fieldear", requisito="R-ALB.1, R-ALC.3")
def resolver_en_alchemer(ctx, actor, params, cuerpo, consulta):
    """D99 · R-ALB.1 — la encuesta a partir de lo que se pegó (la URL del
    enlace, la de edición o el id) o de lo que se eligió del catálogo:
    **una llamada** a Alchemer (`GET /survey/{id}`). Devuelve título,
    estado, cuántas preguntas y si guarda el parámetro. No vincula nada."""
    alchemer_id = alchemer.id_de(alchemer_catalogo.exigir_texto((cuerpo or {}).get("texto")))
    traido = _con_alchemer(alchemer.cuestionario, alchemer_id)
    return 200, {"id": traido["alchemer_id"], "titulo": traido["titulo"],
                 "estado": traido["estado"], "preguntas": len(traido["preguntas"]),
                 "parametro": traido["parametro"],
                 "captura_parametro": traido["captura_parametro"],
                 "aviso": alchemer.aviso_de_parametro(traido["captura_parametro"],
                                                      traido["parametro"])}


@ruta("GET", "/alchemer/encuestas/<alchemer_id>/enlaces", "fieldear", requisito="R-ALB.5")
def enlaces_en_alchemer(ctx, actor, params, cuerpo, consulta):
    """D99 · R-ALB.5 — los enlaces de una encuesta (**una llamada**), con su
    nombre, estado y URL completa con el parámetro."""
    alchemer_id = alchemer.id_de(params["alchemer_id"])
    return 200, {"items": _con_alchemer(alchemer.enlaces, alchemer_id)}


@ruta("GET", "/alchemer/sincronizacion", "fieldear", requisito="R-ALB.2")
def estado_de_sincronizacion(ctx, actor, params, cuerpo, consulta):
    """El avance de la sincronización del catálogo, derivado de sus páginas."""
    return 200, alchemer_catalogo.estado(ctx.boveda)


@ruta("POST", "/alchemer/sincronizacion", "fieldear", requisito="R-ALB.2")
def lanzar_sincronizacion(ctx, actor, params, cuerpo, consulta):
    """«Actualizar»: encola la sincronización del catálogo (en segundo plano,
    una página de la API por tarea). Si hay una en curso la devuelve, y si
    quedó estancada la reanuda."""
    salida = _con_alchemer(alchemer_catalogo.lanzar, ctx.boveda, actor=actor,
                           encolador=ctx.encolador_alchemer)
    return 202, salida


@ruta("POST", "/encuestas/<encuesta_id>/alchemer/enlace", "fieldear", requisito="R-ALB.5")
def cambiar_enlace_de_alchemer(ctx, actor, params, cuerpo, consulta):
    """D99 · R-ALB.5 — cambia el enlace de Alchemer de una encuesta ya
    vinculada. La URL se relee de Alchemer por el id del enlace (no se toma
    la que manda la pantalla). Con `solo_revisar` devuelve qué cambiaría
    —y qué mensajes de WhatsApp quedarían bloqueados (R-CTL.1)— sin guardar:
    la revisión sale de la misma ruta que guarda."""
    encuesta_id = _entero(params["encuesta_id"])
    cuerpo = cuerpo or {}
    encuesta = encuestas.obtener(ctx.boveda, encuesta_id)
    if not encuesta.get("alchemer_id"):
        raise Conflicto("Esta encuesta no está vinculada a Alchemer.",
                        {"motivo": "sin_alchemer"})
    if not cuerpo.get("enlace_id"):
        raise DatosInvalidos("Elegí un enlace.", {"campo": "enlace_id"})
    elegido = _con_alchemer(alchemer.enlace, encuesta["alchemer_id"], cuerpo["enlace_id"])
    nueva = elegido["url_con_parametro"]
    if cuerpo.get("solo_revisar"):
        return 200, {"enlace": elegido, "url_actual": encuesta.get("url_alchemer"),
                     "url_nueva": nueva, "cambia": nueva != encuesta.get("url_alchemer"),
                     "avisos": encuestas.avisos_de_url(ctx.boveda, encuesta_id, nueva)}
    salida = encuestas.editar(ctx.boveda, encuesta_id, {"url_alchemer": nueva})
    db.ejecutar(ctx.boveda, "update encuesta set alchemer_enlace_id = %s where id = %s",
                (elegido["id"], encuesta_id))
    ctx.boveda.commit()
    return 200, {**salida, "alchemer_enlace_id": elegido["id"], "enlace": elegido}


@ruta("POST", "/encuestas/<encuesta_id>/alchemer", "fieldear", requisito="R-ALC.2, R-ALC.4")
def vincular_con_alchemer(ctx, actor, params, cuerpo, consulta):
    """Vincula la encuesta con una de Alchemer, o **actualiza** su
    cuestionario («Actualizar desde Alchemer»: sin `alchemer_id`, el que ya
    tiene)."""
    encuesta_id = _entero(params["encuesta_id"])
    alchemer_id = (cuerpo or {}).get("alchemer_id") \
        or encuestas.obtener(ctx.boveda, encuesta_id).get("alchemer_id")
    if not alchemer_id:
        raise DatosInvalidos("Esta encuesta no está vinculada a Alchemer: elegí una.",
                             {"campo": "alchemer_id"})
    salida = alchemer.vincular(ctx.boveda, encuesta_id, alchemer_id)
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/encuestas/<encuesta_id>/alchemer/tematicas", "fieldear",
      requisito="R-ALC.4, R-TEM.2")
def proponer_tematicas_desde_alchemer(ctx, actor, params, cuerpo, consulta):
    """La propuesta de temáticas con las preguntas traídas de Alchemer, antes
    del campo. **No escribe**: lo que el analista acepta se guarda con
    `PUT /encuestas/<id>/tematicas`, como siempre (R-TEM)."""
    encuesta_id = _entero(params["encuesta_id"])
    preguntas = alchemer.preguntas_para_tematicas(ctx.boveda, encuesta_id)
    propuesta = tematicas.proponer(ctx.boveda, ctx.proponente_tematicas, preguntas)
    propuesta["actuales"] = tematicas.de_encuesta(ctx.boveda, encuesta_id)
    return 200, propuesta


# ════════════════════════════════════════════════════════════════════
#  R-WA (D98) · La bandeja de WhatsApp
# ════════════════════════════════════════════════════════════════════
#
# El webhook no está acá: es su propia función (`main.whatsappwebhook`),
# pública y con la firma de Meta. Estas rutas son la bandeja, para quien
# tiene `bandeja_whatsapp`: tienen teléfonos, también de gente que no es
# panelista.

@ruta("GET", "/whatsapp/flows", "bandeja_whatsapp", requisito="R-WA.4, R-WA.1")
def bandeja_grupos(ctx, actor, params, cuerpo, consulta):
    """Las encuestas y plantillas con respuestas o comentarios, el estado de
    los avisos (pendientes, fallidos) y los plazos de conservación. Abrir la
    bandeja también purga lo vencido (R-WA.5)."""
    purgado = bandeja_whatsapp.purgar(ctx.boveda)
    ctx.boveda.commit()
    datos = bandeja_whatsapp.config()
    return 200, {
        "items": bandeja_whatsapp.grupos(ctx.boveda),
        "avisos": bandeja_whatsapp.estado_de_avisos(ctx.boveda),
        "configurado": bool(datos["verify_token"] and datos["app_secret"]),
        "conservacion": {"afuera_dias": datos["conservar_afuera_dias"],
                         "aviso_dias": datos["conservar_aviso_dias"]},
        "purgado": purgado,
    }


@ruta("GET", "/whatsapp/respuestas", "bandeja_whatsapp", requisito="R-WA.4")
def bandeja_respuestas(ctx, actor, params, cuerpo, consulta):
    """Las respuestas de Flow de una encuesta o plantilla: una columna por
    campo, las de pantalla en el orden de la planilla."""
    return 200, bandeja_whatsapp.respuestas(
        ctx.boveda, encuesta_id=consulta.get("encuesta_id"), grupo=consulta.get("grupo"),
        desde=consulta.get("desde"), hasta=consulta.get("hasta"))


@ruta("GET", "/whatsapp/comentarios", "bandeja_whatsapp", requisito="R-WA.4")
def bandeja_comentarios(ctx, actor, params, cuerpo, consulta):
    return 200, bandeja_whatsapp.comentarios(
        ctx.boveda, encuesta_id=consulta.get("encuesta_id"), grupo=consulta.get("grupo"),
        desde=consulta.get("desde"), hasta=consulta.get("hasta"))


@ruta("POST", "/whatsapp/exportacion", "bandeja_whatsapp", requisito="R-WA.4")
def bandeja_exportar(ctx, actor, params, cuerpo, consulta):
    """El CSV de lo que se ve con ese filtro. Queda registrado quién lo
    exportó, con qué filtro y cuántas filas."""
    salida = bandeja_whatsapp.exportar(ctx.boveda, cuerpo or {}, actor=actor)
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/whatsapp/avisos/reprocesar", "bandeja_whatsapp", requisito="R-WA.1")
def bandeja_reprocesar(ctx, actor, params, cuerpo, consulta):
    """Vuelve a procesar los avisos que fallaron. El crudo nunca se perdió;
    todo lo que escribe es idempotente por id."""
    return 200, bandeja_whatsapp.reprocesar(ctx.boveda, (cuerpo or {}).get("ids"))


@ruta("GET", "/encuestas/<encuesta_id>/whatsapp/resumen", "ingestar", requisito="R-WA.6")
def whatsapp_de_encuesta(ctx, actor, params, cuerpo, consulta):
    """Cuántas respuestas de WhatsApp tiene la encuesta y cuántas personas
    son nuevas desde la última carga. Sin teléfonos: es para el analista."""
    return 200, bandeja_whatsapp.resumen_de_encuesta(ctx.boveda, _entero(params["encuesta_id"]))


@ruta("POST", "/encuestas/<encuesta_id>/whatsapp/archivo", "ingestar", requisito="R-WA.6")
def whatsapp_como_sav(ctx, actor, params, cuerpo, consulta):
    """R-WA.6 — las respuestas de WhatsApp de la encuesta como un `.sav`,
    con el diccionario del Flow: la pantalla lo abre en el modal de ingesta
    y sigue el proceso de siempre. No escribe nada."""
    encuesta_id = _entero(params["encuesta_id"])
    encuestas.obtener(ctx.boveda, encuesta_id)
    return 200, bandeja_whatsapp.conjunto_de_encuesta(ctx.boveda, encuesta_id)


@ruta("GET", "/encuestas/<encuesta_id>/estados", "leer", requisito="R-CF.1")
def historial_de_estado(ctx, actor, params, cuerpo, consulta):
    """Los cambios de estado de la encuesta: quién, cuándo, de qué a qué."""
    return 200, {"items": encuestas.historial_de_estado(
        ctx.boveda, _entero(params["encuesta_id"]))}


@ruta("POST", "/encuestas/<encuesta_id>/panelistas", "fieldear", requisito="R-CF.2")
def agregar_panelistas(ctx, actor, params, cuerpo, consulta):
    """Suma panelistas a la audiencia, de a uno o pegando una lista (uno por
    línea: id_persona, correo o celular). No crea a nadie; pasa por
    `encuestas.convocar` y devuelve el resultado línea por línea."""
    salida = encuestas.agregar_panelistas(
        ctx.boveda, _entero(params["encuesta_id"]), (cuerpo or {}).get("lineas"),
        actor=actor)
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/encuestas/desde-consulta", "fieldear", requisito="R-EU.5, R-ALE.3")
def encuesta_desde_consulta(ctx, actor, params, cuerpo, consulta):
    """«Crear encuesta con estos panelistas»: una encuesta independiente con
    la selección vigente como audiencia —la sorteada, o la del ranking—, o
    con todo el segmento de una demográfica (`segmento_completo`). Quedan
    afuera la lista negra y quien no tiene `contacto_participacion`, y se
    informa cuántos. Guarda cómo se armó: modo y semilla."""
    cuerpo = cuerpo or {}
    # R-PAR.2 (D96) — la fecha de campo es obligatoria.
    encuestas.exigir_fecha_de_campo(cuerpo.get("fecha_campo"))
    salida = encuestas.crear_desde_consulta(
        ctx.boveda, cuerpo.get("nombre"), cuerpo.get("resultado") or {},
        actor=actor, fecha_campo=cuerpo.get("fecha_campo"),
        publico_objetivo=cuerpo.get("publico_objetivo"),
        descripcion=cuerpo.get("descripcion"), clientes=cuerpo.get("clientes"),
        definicion=cuerpo.get("definicion"),
        segmento_completo=_bandera(cuerpo.get("segmento_completo")),
        cantidad=cuerpo.get("cantidad"), url_alchemer=cuerpo.get("url_alchemer"))
    if cuerpo.get("alchemer_id"):
        # R-ALC.2 (D97) — vinculada a la encuesta de Alchemer elegida.
        salida["alchemer"] = alchemer.vincular(ctx.boveda, salida["id"], cuerpo["alchemer_id"],
                                               enlace_id=cuerpo.get("alchemer_enlace_id"))
    ctx.boveda.commit()
    return 201, salida


@ruta("POST", "/encuestas/<encuesta_id>/audiencia", "fieldear", requisito="R-AU.2")
def agregar_audiencia(ctx, actor, params, cuerpo, consulta):
    """«Agregar a la encuesta X» desde el resultado de una consulta: una
    `cantidad` (sorteada con semilla, o según el modo de una semántica) o
    `segmento_completo`. Por el camino de convocar; queda registrado."""
    cuerpo = cuerpo or {}
    salida = encuestas.agregar_audiencia_desde_consulta(
        ctx.boveda, _entero(params["encuesta_id"]), cuerpo.get("resultado") or {},
        definicion=cuerpo.get("definicion"), actor=actor,
        cantidad=cuerpo.get("cantidad"),
        segmento_completo=_bandera(cuerpo.get("segmento_completo")),
        # D100 · R-AUD.3 — por encima del umbral, en segundo plano.
        encolador=ctx.encolador_audiencia,
        # D106 · R-LEN.5 — el segmento guardado de la ejecución, sin
        # recalcular. Si no viene, se toma del diagnóstico del resultado.
        ejecucion_id=cuerpo.get("ejecucion_id"))
    ctx.boveda.commit()
    return (202 if salida.get("diferido") else 200), salida


@ruta("GET", "/encuestas/<encuesta_id>/audiencia/trabajos/<trabajo_id>", "fieldear",
      requisito="R-AUD.3")
def trabajo_de_audiencia(ctx, actor, params, cuerpo, consulta):
    """El estado de un agregado grande: encolado, procesando, terminado (con
    el mismo resultado que el agregado inmediato) o fallido (con el motivo)."""
    return 200, encuestas.trabajo_de_audiencia(
        ctx.boveda, _entero(params["encuesta_id"]), _entero(params["trabajo_id"]))


@ruta("GET", "/encuestas/<encuesta_id>/audiencia", "leer", requisito="R-AU.2")
def pasos_de_audiencia(ctx, actor, params, cuerpo, consulta):
    """Cómo se armó la audiencia desde consultas, paso a paso."""
    return 200, {"items": encuestas.pasos_de_audiencia(
        ctx.boveda, _entero(params["encuesta_id"]))}


@ruta("POST", "/encuestas/<encuesta_id>/cargas", "ingestar", requisito="R-EU.1")
def nueva_carga_de_encuesta(ctx, actor, params, cuerpo, consulta):
    """Abre una carga (un archivo) dentro del estudio. No vuelve a pedir los
    datos del estudio (R-EU.2): solo los del archivo —nombre, tipo de datos
    y modo de relevamiento—. Después sigue el flujo de la carga de siempre:
    `/cargas/<id>/analizar` y `/cargas/<id>/ingesta`."""
    encuesta_id = _entero(params["encuesta_id"])
    cuerpo = cuerpo or {}
    # D92 · R-CAN-C.3 — cada carga nueva limpia las provisorias abandonadas.
    limpieza = cargas.limpiar_provisorias(ctx.boveda, actor=actor)
    carga = cargas.crear(
        ctx.boveda, cuerpo.get("nombre"), cuerpo.get("descripcion"), actor,
        tipo_datos_origen=cuerpo.get("tipo_datos_origen"),
        tipo_datos_origen_otro=cuerpo.get("tipo_datos_origen_otro"),
        modo_relevamiento=cuerpo.get("modo_relevamiento"),
        modo_relevamiento_otro=cuerpo.get("modo_relevamiento_otro"),
        exigir_origen=True, encuesta_id=encuesta_id,
        # R-CAN-C.1 — provisoria hasta que se confirma la ingesta. La
        # encuesta ya existía: ella no se vuelve provisoria.
        provisoria=True)
    ctx.boveda.commit()
    return 201, {**carga, "limpieza": limpieza}


@ruta("PUT", "/encuestas/<encuesta_id>/tematicas", "ingestar", requisito="R-EU.2")
def guardar_tematicas_de_encuesta(ctx, actor, params, cuerpo, consulta):
    """Las temáticas del estudio: las mismas que se editan desde cualquiera
    de sus cargas. Recalcula las de cada panelista."""
    encuesta_id = _entero(params["encuesta_id"])
    salida = tematicas.guardar_de_encuesta(
        ctx.boveda, encuesta_id, (cuerpo or {}).get("tematicas"),
        conn_semantica=ctx.semantica,
        puede_desmarcar=actor.puede("gestionar_atributos"))
    ctx.boveda.commit()
    return 200, {"tematicas": salida}


@ruta("POST", "/encuestas/<encuesta_id>/borrado", "borrar_encuesta", requisito="R-EU.9")
def borrar_encuesta(ctx, actor, params, cuerpo, consulta):
    """Borra un estudio (sus respuestas, participaciones y cargas; las
    personas quedan), o con `solo_revisar` muestra qué haría. Exige
    `confirmacion` con el nombre exacto. Con un borrado a medias, lo termina."""
    cuerpo = cuerpo or {}
    return encuestas_borrado.lanzar(
        ctx.boveda, ctx.semantica, _entero(params["encuesta_id"]),
        confirmacion=cuerpo.get("confirmacion"), actor=actor,
        solo_revisar=_revision_pedida(cuerpo))


@ruta("POST", "/encuestas/<encuesta_id>/convocatoria", "fieldear", requisito="R1.5")
def convocar(ctx, actor, params, cuerpo, consulta):
    resultado = encuestas.convocar(
        ctx.boveda,
        _entero(params["encuesta_id"]),
        cuerpo.get("ids_persona"),
        todo_el_panel=bool(cuerpo.get("todo_el_panel")),
        actor=actor,
    )
    ctx.boveda.commit()
    return 200, resultado


@ruta("GET", "/encuestas/<encuesta_id>/participacion", "leer", requisito="R-ENC.1, R-SEG.1")
def ver_participacion(ctx, actor, params, cuerpo, consulta):
    """R-ENC.1 — la lista de respondentes o de convocatoria, de a 50,
    paginada en el servidor: `pagina`, `buscar` (nombre o identificador),
    `respondio`, `convocado` (sí/no) y `mensaje_id` con `estado_mensaje`
    (R-SEG.1: `no_enviado,enviado,entregado,leido,fallido`, por el último
    envío) o `recibio` (sí/no). Cada panelista trae los mensajes que se le
    enviaron (R-CF.6) y, con un mensaje elegido, su estado."""
    return 200, encuestas.pagina_de_participacion(
        ctx.boveda, _entero(params["encuesta_id"]),
        pagina=_entero(consulta.get("pagina"), 1),
        por_pagina=_entero(consulta.get("por_pagina")),
        buscar=consulta.get("buscar"), respondio=consulta.get("respondio"),
        convocado=consulta.get("convocado"), mensaje_id=_entero(consulta.get("mensaje_id")),
        recibio=consulta.get("recibio"), estado_mensaje=consulta.get("estado_mensaje"))


# ── D85 · Los mensajes de la encuesta (R-CF.4 a R-CF.8) ──────────────

@ruta("GET", "/mensajes/plantillas", "leer", requisito="R-CF.4")
def plantillas_para_mensajes(ctx, actor, params, cuerpo, consulta):
    """Las plantillas aprobadas que sirven para un mensaje —de botón de URL,
    de Flow o de solo texto—, con su botón y cuántos parámetros lleva el
    texto, y de dónde puede salir cada parámetro."""
    return 200, mensajes.plantillas_para_mensajes()


@ruta("GET", "/encuestas/<encuesta_id>/mensajes", "leer", requisito="R-CF.4")
def listar_mensajes(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": mensajes.listar(ctx.boveda, _entero(params["encuesta_id"])),
                 "publicos": mensajes.PUBLICOS}


@ruta("POST", "/encuestas/<encuesta_id>/mensajes", "fieldear", requisito="R-CF.4, R-CF.8")
def crear_mensaje(ctx, actor, params, cuerpo, consulta):
    """Un mensaje nuevo: WhatsApp (plantilla aprobada y de dónde sale cada
    parámetro) o correo (asunto y cuerpo). Si el botón de la plantilla no
    coincide con la URL de Alchemer, `409 url_distinta` hasta confirmar."""
    salida = mensajes.guardar(ctx.boveda, _entero(params["encuesta_id"]), cuerpo,
                              actor=actor)
    ctx.boveda.commit()
    return 201, salida


@ruta("PATCH", "/encuestas/<encuesta_id>/mensajes/<mensaje_id>", "fieldear",
      requisito="R-CF.4, R-CF.8")
def editar_mensaje(ctx, actor, params, cuerpo, consulta):
    salida = mensajes.guardar(ctx.boveda, _entero(params["encuesta_id"]), cuerpo,
                              actor=actor, mensaje_id=_entero(params["mensaje_id"]))
    ctx.boveda.commit()
    return 200, salida


@ruta("DELETE", "/encuestas/<encuesta_id>/mensajes/<mensaje_id>", "fieldear",
      requisito="R-CF.4")
def borrar_mensaje(ctx, actor, params, cuerpo, consulta):
    """Solo un mensaje que nunca se envió: su registro es lo que dice a quién
    se le escribió."""
    salida = mensajes.borrar(ctx.boveda, _entero(params["encuesta_id"]),
                             _entero(params["mensaje_id"]))
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/encuestas/<encuesta_id>/mensajes/<mensaje_id>/envio", "enviar_mensajes",
      requisito="R-CF.5, R-CF.6, R-SEG.3")
def enviar_mensaje(ctx, actor, params, cuerpo, consulta):
    """Envía el mensaje a un público (`todos`, `no_enviado`,
    `no_contestaron`, `respondieron`). Con `solo_revisar`, la vista previa:
    a cuántos les llega y quiénes quedan afuera, por motivo. Sin él, lo
    encola en lotes (`202`) y la pantalla sigue el avance.

    R-SEG.3 — `publico: individual` con `id_persona` es el envío a una
    persona de la convocatoria, con las mismas reglas. Si ya lo recibió,
    enviar exige `confirmar_reenvio`."""
    cuerpo = cuerpo or {}
    return mensajes.lanzar(
        ctx.boveda, _entero(params["encuesta_id"]), _entero(params["mensaje_id"]),
        cuerpo.get("publico") or mensajes.NO_ENVIADO, actor=actor,
        solo_revisar=_revision_pedida(cuerpo), encolador=ctx.encolador,
        id_persona=cuerpo.get("id_persona"),
        confirmar_reenvio=cuerpo.get("confirmar_reenvio") is True)


# ── D104 · R-SEG.2 · La vista por envío ──────────────────────────────

@ruta("GET", "/encuestas/<encuesta_id>/mensajes/<mensaje_id>/lanzamientos", "leer",
      requisito="R-SEG.2")
def ver_lanzamientos(ctx, actor, params, cuerpo, consulta):
    """Cada lanzamiento del mensaje: cuándo, quién, a qué público, cuántos
    destinatarios y cuántos en cada estado."""
    return 200, {"items": mensajes.lanzamientos(
        ctx.boveda, _entero(params["encuesta_id"]), _entero(params["mensaje_id"])),
        "estados": mensajes.ESTADOS_DE_SEGUIMIENTO}


@ruta("GET", "/encuestas/<encuesta_id>/mensajes/<mensaje_id>/lanzamientos/<trabajo_id>",
      "leer", requisito="R-SEG.2")
def ver_destinatarios(ctx, actor, params, cuerpo, consulta):
    """Los destinatarios de un lanzamiento, con su estado y el motivo de los
    fallidos, agrupados por motivo. `estado` (lista), `buscar` (nombre o
    celular) y `pagina`. El celular completo lo ve quien ve el contacto en la
    ficha (`reidentificar`); el resto, enmascarado."""
    return 200, mensajes.destinatarios(
        ctx.boveda, _entero(params["encuesta_id"]), _entero(params["mensaje_id"]),
        params["trabajo_id"], estados=consulta.get("estado"), buscar=consulta.get("buscar"),
        pagina=_entero(consulta.get("pagina"), 1),
        por_pagina=_entero(consulta.get("por_pagina")),
        celular_completo=actor.puede("reidentificar"))


@ruta("POST", "/encuestas/<encuesta_id>/mensajes/<mensaje_id>/lanzamientos/<trabajo_id>/csv",
      "enviar_mensajes", requisito="R-SEG.2")
def exportar_destinatarios(ctx, actor, params, cuerpo, consulta):
    """El CSV de los destinatarios con el filtro que se ve. Lleva celulares:
    queda registrado en `envio_exportacion`."""
    cuerpo = cuerpo or {}
    salida = mensajes.exportar_destinatarios(
        ctx.boveda, _entero(params["encuesta_id"]), _entero(params["mensaje_id"]),
        params["trabajo_id"], estados=cuerpo.get("estado"), buscar=cuerpo.get("buscar"),
        celular_completo=actor.puede("reidentificar"), actor=actor)
    ctx.boveda.commit()
    return 200, salida


# ── D105 · R-SEG.4 · Envíos de prueba ────────────────────────────────

@ruta("GET", "/encuestas/<encuesta_id>/mensajes/<mensaje_id>/pruebas", "leer",
      requisito="R-SEG.4")
def ver_pruebas(ctx, actor, params, cuerpo, consulta):
    return 200, mensajes.pruebas(ctx.boveda, _entero(params["encuesta_id"]),
                                 _entero(params["mensaje_id"]))


@ruta("POST", "/encuestas/<encuesta_id>/mensajes/<mensaje_id>/pruebas", "enviar_mensajes",
      requisito="R-SEG.4")
def enviar_prueba(ctx, actor, params, cuerpo, consulta):
    """Manda el mensaje a un número de prueba. No crea persona ni
    convocatoria; el botón lleva `prueba`, nunca un id_persona; tope diario
    por mensaje."""
    cuerpo = cuerpo or {}
    return 201, mensajes.enviar_prueba(
        ctx.boveda, _entero(params["encuesta_id"]), _entero(params["mensaje_id"]),
        cuerpo.get("celular"), nombre=cuerpo.get("nombre"), actor=actor)


@ruta("GET", "/encuestas/<encuesta_id>/muestra", "leer", requisito="R3.12")
def exportar_muestra(ctx, actor, params, cuerpo, consulta):
    """La muestra de la ola para precargar en la plataforma de campo.

    Seudónima por defecto: solo `id_persona`, que es lo que hace falta para
    que el identificador del sistema viaje al campo y vuelva en el archivo.

    `con_contacto=1` la convierte en una reidentificación —nombre, documento,
    correo— y por eso exige el permiso de exportar identificado y queda
    registrada, igual que R3.10. Que el equipo de campo necesite llamar a la
    gente no lo hace un caso distinto: lo que sale es PII.
    """
    encuesta_id = _entero(params["encuesta_id"])
    con_contacto = str(consulta.get("con_contacto") or "").lower() in ("1", "true", "si", "sí")

    if con_contacto:
        actor.exigir("exportar_identificado")

    muestra = encuestas.exportar_muestra(
        ctx.boveda, encuesta_id, con_contacto=con_contacto)

    if con_contacto:
        auditoria.registrar_reidentificacion(
            ctx.boveda, muestra["ids_persona"], actor=actor,
            motivo="exportacion",
            contexto={"ruta": f"GET /encuestas/{encuesta_id}/muestra",
                      "personas": muestra["personas"],
                      "para": "precarga de campo"},
        )
        ctx.boveda.commit()

    # La lista de ids ya va en el CSV; repetirla en el JSON solo hace el
    # cuerpo más grande.
    muestra.pop("ids_persona", None)
    return 200, muestra


@ruta("GET", "/encuestas/<encuesta_id>/cruce", "leer", requisito="R1.5, R1.6")
def verificar_cruce(ctx, actor, params, cuerpo, consulta):
    return 200, encuestas.verificar_cruce(
        ctx.boveda, ctx.semantica, _entero(params["encuesta_id"])
    )


# ════════════════════════════════════════════════════════════════════
#  Auditoría del guardrail de PII
# ════════════════════════════════════════════════════════════════════

@ruta("GET", "/auditoria/pii", "leer", requisito="R1.6")
def auditoria_pii(ctx, actor, params, cuerpo, consulta):
    """Auditoría en vivo: columnas de PII en el store semántico. Debe dar 0."""
    hallazgos = semantica.auditar_columnas(ctx.semantica)
    return (200 if not hallazgos else 500), {
        "limpio": not hallazgos,
        "hallazgos": hallazgos,
    }


# ════════════════════════════════════════════════════════════════════
#  Consultas (R2.4, R2.5, R2.7 a R2.11 + P1)
# ════════════════════════════════════════════════════════════════════

@ruta("POST", "/consultas", "consultar",
      requisito="R2.4, R2.5, R2.7, R2.8, R2.9, R2.10, R2.11, R-CS.2, R-CS.5")
def correr_consulta(ctx, actor, params, cuerpo, consulta):
    """Corre una consulta. El resultado identifica por `id_persona`: no sale
    PII de acá.

    Con `formato=csv` devuelve el mismo ranking serializado en CSV dentro del
    JSON (`{formato, nombre_archivo, csv}`) en vez de un cuerpo `text/csv`.
    Es a propósito: así el contrato de la API sigue siendo «JSON siempre», el
    router sigue devolviendo dicts y se puede probar sin HTTP. El navegador
    arma la descarga con eso.

    R-CS — la misma ruta atiende los dos alcances y la estimación. Con
    `solo_estimar` no corre nada: devuelve lo que costaría (A2), y es lo que
    la pantalla muestra antes de confirmar. Con `alcance: completo` (y
    `presupuesto_usd` y `confirmar_costo`) encola la ejecución y responde
    202 con su estado: los resultados se leen en `/consultas/ejecuciones/<id>`.
    Una ruta aparte para estimar empezaría igual y divergiría, y lo que
    divergiría es el número que se muestra antes de gastar.
    """
    # R-TEM.6 — filtrar por una temática especial es de quien tiene el
    # permiso. Antes de estimar, lanzar o correr nada.
    tematicas.exigir_permiso_para_criterios(
        ctx.boveda, cuerpo.get("criterios"), actor)
    alcance = (cuerpo.get("alcance") or consultas.EXPLORATORIO).strip().lower()
    if alcance == consultas.COMPLETO:
        if cuerpo.get("solo_estimar"):
            return 200, consulta_completa.estimar(ctx, cuerpo)
        # Quién puede lanzar una ejecución que cuesta dólares es una
        # decisión de producto, no de quien tiene `consultar` (A2).
        actor.exigir("consulta_completa")
        return 202, consulta_completa.lanzar(ctx, cuerpo, actor=actor.uid)
    if cuerpo.get("solo_estimar"):
        definicion = consultas.normalizar_definicion(cuerpo, ctx.boveda)
        textos = [c["texto"] for c in definicion["criterios"] if c["tipo"] == "semantico"]
        return 200, {
            "alcance": consultas.EXPLORATORIO,
            "solo_estimar": True,
            "estimacion": costo_consulta.estimar_exploratoria(
                textos, definicion["top_k"], consultas.MAX_EVIDENCIAS_POR_INDIVIDUO,
                getattr(ctx.verificador, "tam_lote", None)
                or mod_verificacion.TAM_LOTE_POR_DEFECTO),
        }

    resultado = consultas.ejecutar(ctx, cuerpo, actor=actor.uid)
    formato = (cuerpo.get("formato") or consulta.get("formato") or "json").lower()
    if formato == "csv":
        return 200, {
            "formato": "csv",
            "nombre_archivo": "consulta.csv",
            "filas": resultado["total"],
            "csv": consultas.a_csv(resultado),
            "puente": resultado["puente"],
            "degradaciones": resultado["degradaciones"],
            "diagnostico": resultado["diagnostico"],
        }
    # R-LN.2 — marcados, no ocultos; el motivo, para quien puede verlo.
    lista_negra.marcar(ctx.boveda, resultado.get("items"),
                       con_motivo=actor.puede("ver_lista_negra"))
    return 200, resultado


@ruta("GET", "/consultas/ejecuciones", "consultar", requisito="R-CS.5")
def listar_ejecuciones_completas(ctx, actor, params, cuerpo, consulta):
    """Las consultas completas recientes, con su avance y su gasto. Es lo
    que deja volver a la pantalla y encontrar la de ayer."""
    return 200, {"items": consulta_completa.listar(
        ctx.boveda, _entero(consulta.get("limite"), 20))}


@ruta("GET", "/consultas/ejecuciones/<ejecucion_id>", "consultar", requisito="R-CS.5")
def ver_ejecucion_completa(ctx, actor, params, cuerpo, consulta):
    """El resultado de una completa, paginado, armado al leer con el gate de
    hoy. Se puede pedir en curso: lo que falta figura «sin verificar»."""
    ejecucion_id = _uuid(params.get("ejecucion_id"))
    if consulta.get("solo_estado"):
        return 200, consulta_completa.estado(ctx.boveda, ejecucion_id)
    if (consulta.get("formato") or "").lower() == "csv":
        resultado = consulta_completa.resultado(ctx, ejecucion_id, todas=True)
        return 200, {"formato": "csv", "nombre_archivo": "consulta-completa.csv",
                     "filas": resultado["total"], "csv": consultas.a_csv(resultado)}
    resultado = consulta_completa.resultado(
        ctx, ejecucion_id, pagina=_entero(consulta.get("pagina"), 1),
        por_pagina=_entero(consulta.get("por_pagina")))
    lista_negra.marcar(ctx.boveda, resultado.get("items"),
                       con_motivo=actor.puede("ver_lista_negra"))
    return 200, resultado


@ruta("POST", "/consultas/ejecuciones/<ejecucion_id>/reintentar", "consulta_completa",
      requisito="R-CS.5")
def reintentar_ejecucion_completa(ctx, actor, params, cuerpo, consulta):
    """Reencola los lotes fallidos; con `presupuesto_usd` mayor, también los
    omitidos por presupuesto."""
    return 200, consulta_completa.reintentar(
        ctx.boveda, _uuid(params.get("ejecucion_id")), cuerpo.get("presupuesto_usd"))


@ruta("POST", "/consultas/ejecuciones/<ejecucion_id>/cancelar", "consulta_completa",
      requisito="R-CS.5")
def cancelar_ejecucion_completa(ctx, actor, params, cuerpo, consulta):
    return 200, consulta_completa.cancelar(ctx.boveda, _uuid(params.get("ejecucion_id")))


def _uuid(valor):
    valor = (valor or "").strip()
    if not re.fullmatch(r"[0-9a-fA-F-]{36}", valor):
        raise DatosInvalidos("No es un identificador de ejecución.")
    return valor


@ruta("GET", "/consultas/guardadas", "consultar", requisito="P1")
def listar_consultas_guardadas(ctx, actor, params, cuerpo, consulta):
    return 200, {
        "items": consultas.listar_guardadas(
            ctx.boveda, _entero(consulta.get("panel_id"))
        )
    }


@ruta("POST", "/consultas/guardadas", "consultar", requisito="P1")
def guardar_consulta(ctx, actor, params, cuerpo, consulta):
    resultado = consultas.guardar(
        ctx.boveda, cuerpo.get("nombre"), cuerpo.get("definicion") or cuerpo,
        descripcion=cuerpo.get("descripcion"), actor=actor.uid,
    )
    ctx.boveda.commit()
    return 201, resultado


@ruta("GET", "/consultas/guardadas/<consulta_id>", "consultar", requisito="P1")
def ver_consulta_guardada(ctx, actor, params, cuerpo, consulta):
    return 200, consultas.obtener_guardada(ctx.boveda, _entero(params["consulta_id"]))


@ruta("GET", "/consultas/capturas/<ejecucion_id>", "depurar_verificacion",
      requisito="R-VER.10")
def capturas_de_verificacion(ctx, actor, params, cuerpo, consulta):
    """El intercambio con Claude de una consulta ya ejecutada: lo que se
    mandó y lo que volvió, por lote y por intento.

    Solo admin (`depurar_verificacion`): son respuestas de encuesta en
    bruto, y aunque no lleven identificadores no son para cualquiera que
    pueda consultar. Si no hay nada, se dice por qué en vez de devolver una
    lista vacía que parezca «no hubo intercambio»."""
    ejecucion_id = (params.get("ejecucion_id") or "").strip()
    if not re.fullmatch(r"[0-9a-fA-F-]{36}", ejecucion_id):
        raise DatosInvalidos("`ejecucion_id` no es un identificador de ejecución.")
    capturas = mod_verificacion.capturas_de(ctx.semantica, ejecucion_id)
    salida = {
        "ejecucion_id": ejecucion_id,
        "modo_activo_ahora": mod_verificacion.depuracion_activa(),
        "dias_de_retencion": mod_verificacion.DIAS_DE_CAPTURA,
        "capturas": capturas,
    }
    if not capturas:
        salida["explicacion"] = (
            "No hay capturas para esta ejecución. O el modo de depuración "
            "(VERIFICACION_DEPURACION) estaba apagado cuando corrió, o ya "
            f"vencieron ({mod_verificacion.DIAS_DE_CAPTURA} días), o la consulta "
            "no llegó a llamar a la API.")
    return 200, salida


@ruta("DELETE", "/consultas/guardadas/<consulta_id>", "consultar", requisito="P1")
def borrar_consulta_guardada(ctx, actor, params, cuerpo, consulta):
    resultado = consultas.borrar_guardada(ctx.boveda, _entero(params["consulta_id"]))
    ctx.boveda.commit()
    return 200, resultado


# ════════════════════════════════════════════════════════════════════
#  Reidentificación (P1) — id_persona → PII, con registro
# ════════════════════════════════════════════════════════════════════

@ruta("POST", "/reidentificacion", "reidentificar", requisito="P1")
def reidentificar(ctx, actor, params, cuerpo, consulta):
    """Traduce una lista de `id_persona` a datos de contacto.

    Es el paso que convierte un ranking en una convocatoria, y el único lugar
    de la Fase 2 donde sale PII. Cada traducción queda registrada con autor,
    fecha y motivo antes de devolver la respuesta.
    """
    ids = cuerpo.get("ids_persona") or []
    if not ids:
        raise DatosInvalidos("Hace falta al menos un id_persona.")
    resultado = personas.reidentificar(ctx.boveda, ids)
    auditoria.registrar_reidentificacion(
        ctx.boveda, [i["id_persona"] for i in resultado["items"]], actor=actor,
        motivo=(cuerpo.get("motivo") or "consulta"),
        contexto={"ruta": "POST /reidentificacion", "pedidos": len(ids)},
    )
    ctx.boveda.commit()
    return 200, resultado


@ruta("GET", "/reidentificacion", "cumplimiento", requisito="P1, R-AUD.1")
def listar_reidentificaciones(ctx, actor, params, cuerpo, consulta):
    """El registro de reidentificaciones. Lo lee cumplimiento (admin / dpo):
    es la evidencia de que el puente entre stores se usa y se controla.

    R-AUD.1 — con `eventos=1`, agrupado por evento (quién, cuándo, motivo y
    a cuántas personas), paginado y con filtros por usuario (`actor`), fecha
    (`desde`, `hasta`) y panelista (`panelista`). Es lo que muestra la
    pantalla de Cumplimiento; sin la bandera, la lista por fila de siempre."""
    if _bandera(consulta.get("eventos")):
        return 200, auditoria.eventos_de_reidentificacion(
            ctx.boveda, actor=consulta.get("actor"),
            desde=_fecha_iso(consulta.get("desde")), hasta=_fecha_iso(consulta.get("hasta")),
            panelista=consulta.get("panelista"),
            limite=min(_entero(consulta.get("limite"), 50) or 50, 200),
            desplazamiento=_entero(consulta.get("desde_fila"), 0) or 0)
    return 200, {
        "items": auditoria.listar_reidentificaciones(
            ctx.boveda,
            id_persona=consulta.get("id_persona"),
            actor_uid=consulta.get("actor_uid"),
            limite=min(_entero(consulta.get("limite"), 200) or 200, 1000),
        )
    }


# ════════════════════════════════════════════════════════════════════
#  Composición y universo de referencia (R2.2, R2.3 + P1)
# ════════════════════════════════════════════════════════════════════

def _momento(ctx, consulta):
    """R4.1.a — a qué fecha se pide la composición.

    Se puede pedir por fecha (`?momento=2025-03-01`) o por ola
    (`?encuesta=12`), que es como lo piensa un analista: no «al 1 de marzo»
    sino «como estaba cuando salimos a campo con esa encuesta». La fecha de
    campo de la encuesta es la que manda; si no la tiene cargada se usa cuándo
    se creó, que es lo más cerca que hay.
    """
    if consulta.get("momento"):
        return str(consulta["momento"])
    if not consulta.get("encuesta"):
        return None
    fila = db.una(
        ctx.boveda,
        "select nombre, fecha_campo, creado_en from encuesta where id = %s",
        (_entero(consulta["encuesta"]),))
    if not fila:
        raise NoEncontrado(f"No existe la encuesta {consulta['encuesta']}.")
    return str(fila["fecha_campo"] or fila["creado_en"])


def _dimensiones_y_cruce(consulta):
    dimensiones = consulta.get("dimensiones")
    if isinstance(dimensiones, str):
        dimensiones = [d for d in dimensiones.split(",") if d.strip()]
    cruce_de = consulta.get("cruce")
    if isinstance(cruce_de, str):
        cruce_de = [d.strip() for d in cruce_de.split(",") if d.strip()]
    if cruce_de and len(cruce_de) != 2:
        raise DatosInvalidos(
            "El cruce necesita exactamente dos dimensiones, separadas por coma "
            "(por ejemplo `cruce=sexo,tramo_etario`)."
        )
    return dimensiones, cruce_de


@ruta("GET", "/composicion", "leer", requisito="R-ORG.2, R-ORG.3, R-EU.11, R-COMP.1")
def ver_composicion_de_ambito(ctx, actor, params, cuerpo, consulta):
    """La composición de un ámbito: `ambito=todos`, `ambito=panel&panel_id=…`,
    `ambito=carga&carga_id=…` o `ambito=encuesta&encuesta_id=…` (R-EU.11:
    respondentes frente a convocados, con la tasa de respuesta de cada
    segmento). El ámbito vuelve en la respuesta, junto al resultado, para
    que la pantalla diga qué se está mirando."""
    dimensiones, cruce_de = _dimensiones_y_cruce(consulta)
    ambito = (consulta.get("ambito") or "panel").strip().lower()
    referencia = _entero(consulta.get({"carga": "carga_id",
                                       "encuesta": "encuesta_id"}.get(ambito, "panel_id")))
    momento = _momento(ctx, consulta)
    estado = consulta.get("estado", "activo")
    salida = composicion.composicion_de_ambito(
        ctx.boveda, ambito, referencia,
        dimensiones=dimensiones or None,
        cruce_de=cruce_de or None,
        estado=estado,
        momento=momento,
    )
    # R-TEM.6 — cuántos del ámbito tienen información sobre cada temática.
    # Es la pregunta de factibilidad, contada en la bóveda. Las especiales,
    # solo para quien tiene el permiso. A fecha no: las temáticas son de hoy.
    if not momento:
        salida["tematicas"] = tematicas.composicion(
            ctx.boveda, composicion.universo_de_ambito(ambito, referencia, estado),
            salida["miembros"],
            incluir_especiales=actor.puede("tematicas_especiales"))
    # R-COMP.1 — el umbral de base chica es configurable; se puede pedir otro
    # para esta vista (`base_chica`).
    if _entero(consulta.get("base_chica")):
        composicion.con_base_chica(salida, max(1, _entero(consulta.get("base_chica"))))
    salida["vistas_de_cruce"] = composicion.VISTAS_DE_CRUCE
    return 200, salida


@ruta("POST", "/consultas/composicion", "consultar", requisito="R-CON.3")
def composicion_de_consulta(ctx, actor, params, cuerpo, consulta):
    """R-CON.3 — la composición del resultado de una consulta. Sin criterios
    semánticos: `definicion` (con la `semilla` del resultado) → el segmento
    completo, la muestra sorteada y la diferencia por categoría, marcando las
    que pasan `umbral_pp`. Semántica: `ids_persona` del resultado → su
    composición. Todo en la bóveda: no abre el store semántico."""
    cuerpo = cuerpo or {}
    definicion = cuerpo.get("definicion")
    if isinstance(definicion, dict):
        # R-TEM.6 — el mismo control que al correr la consulta.
        tematicas.exigir_permiso_para_criterios(
            ctx.boveda, definicion.get("criterios"), actor)
    dimensiones, cruce_de = _dimensiones_y_cruce(cuerpo)
    salida = composicion.composicion_de_consulta(
        ctx.boveda, definicion=definicion, ids_persona=cuerpo.get("ids_persona"),
        dimensiones=dimensiones or None, cruce_de=cruce_de or None,
        umbral=cuerpo.get("umbral_pp"), cantidad=_entero(cuerpo.get("cantidad")),
        # D106 · R-LEN.3 — el segmento guardado de la ejecución.
        ejecucion_id=cuerpo.get("ejecucion_id"))
    salida["vistas_de_cruce"] = composicion.VISTAS_DE_CRUCE
    return 200, salida


@ruta("GET", "/composicion/todos/objetivo", "leer", requisito="R-ORG.3")
def ver_objetivo_de_todos(ctx, actor, params, cuerpo, consulta):
    return 200, composicion.obtener_objetivo_de_todos(ctx.boveda)


@ruta("PUT", "/composicion/todos/objetivo", "gestionar_paneles", requisito="R-ORG.3")
def cargar_objetivo_de_todos(ctx, actor, params, cuerpo, consulta):
    """El universo de referencia de toda la bóveda. Mismo permiso que el de
    un panel: es la misma decisión, sobre otro conjunto."""
    resultado = composicion.guardar_objetivo_de_todos(
        ctx.boveda, cuerpo.get("objetivos") or cuerpo.get("items") or [])
    ctx.boveda.commit()
    return 200, resultado


@ruta("DELETE", "/composicion/todos/objetivo", "gestionar_paneles", requisito="R-ORG.3")
def borrar_objetivo_de_todos(ctx, actor, params, cuerpo, consulta):
    resultado = composicion.borrar_objetivo_de_todos(
        ctx.boveda, consulta.get("dimension"))
    ctx.boveda.commit()
    return 200, resultado


@ruta("GET", "/paneles/<panel_id>/composicion", "leer", requisito="R2.3")
def ver_composicion(ctx, actor, params, cuerpo, consulta):
    dimensiones, cruce_de = _dimensiones_y_cruce(consulta)
    return 200, composicion.composicion(
        ctx.boveda, _entero(params["panel_id"]),
        dimensiones=dimensiones or None,
        estado=consulta.get("estado", "activo"),
        cruce_de=cruce_de or None,
        momento=_momento(ctx, consulta),
    )


@ruta("GET", "/paneles/<panel_id>/objetivo", "leer", requisito="R2.2")
def ver_objetivo(ctx, actor, params, cuerpo, consulta):
    return 200, composicion.obtener_objetivo(ctx.boveda, _entero(params["panel_id"]))


@ruta("PUT", "/paneles/<panel_id>/objetivo", "gestionar_paneles", requisito="R2.2")
def cargar_objetivo(ctx, actor, params, cuerpo, consulta):
    resultado = composicion.guardar_objetivo(
        ctx.boveda, _entero(params["panel_id"]),
        cuerpo.get("objetivos") or cuerpo.get("items") or [],
    )
    ctx.boveda.commit()
    return 200, resultado


@ruta("DELETE", "/paneles/<panel_id>/objetivo", "gestionar_paneles", requisito="R2.2")
def borrar_objetivo(ctx, actor, params, cuerpo, consulta):
    resultado = composicion.borrar_objetivo(
        ctx.boveda, _entero(params["panel_id"]), consulta.get("dimension")
    )
    ctx.boveda.commit()
    return 200, resultado


# ════════════════════════════════════════════════════════════════════
#  Participación (R2.1, R2.6)
# ════════════════════════════════════════════════════════════════════

@ruta("GET", "/paneles/<panel_id>/participacion", "leer", requisito="R2.1, R2.6")
def tablero_participacion(ctx, actor, params, cuerpo, consulta):
    return 200, participacion.tablero(
        ctx.boveda, _entero(params["panel_id"]),
        estado=consulta.get("estado", "activo"),
    )


@ruta("GET", "/participacion/olas", "leer", requisito="R2.1")
def participacion_por_ola(ctx, actor, params, cuerpo, consulta):
    return 200, {
        "items": participacion.por_ola(ctx.boveda, _entero(consulta.get("panel_id")))
    }


# ════════════════════════════════════════════════════════════════════
#  R2.12 — Gestión de usuarios de la app (solapa Configuración)
#  Todas exigen `gestionar_usuarios`, que solo tiene `admin`.
# ════════════════════════════════════════════════════════════════════

@ruta("GET", "/usuarios", "gestionar_usuarios", requisito="R2.12")
def listar_usuarios(ctx, actor, params, cuerpo, consulta):
    return 200, usuarios.listar(ctx.padron)


@ruta("POST", "/usuarios", "gestionar_usuarios", requisito="R2.12")
def alta_usuario(ctx, actor, params, cuerpo, consulta):
    resultado = usuarios.alta(ctx.boveda, ctx.padron, cuerpo, actor)
    ctx.boveda.commit()
    return (201 if resultado["estado"] == "creado" else 200), resultado


@ruta("PATCH", "/usuarios/<uid>", "gestionar_usuarios", requisito="R2.12")
def cambiar_usuario(ctx, actor, params, cuerpo, consulta):
    resultado = usuarios.cambiar(ctx.boveda, ctx.padron, params["uid"], cuerpo, actor)
    ctx.boveda.commit()
    return 200, resultado


@ruta("POST", "/usuarios/<uid>/acceso", "gestionar_usuarios", requisito="R2.12")
def acceso_usuario(ctx, actor, params, cuerpo, consulta):
    """Un enlace nuevo para que la persona fije su clave.

    Existe porque el del alta se muestra una vez y no se guarda: si se
    perdió, no se recupera, se genera otro. `POST` y no `GET` porque tiene
    efecto —emite una credencial de un solo uso y escribe auditoría—, y un
    `GET` con efectos es algo que un prefetch o un bot de enlaces puede
    disparar solo.
    """
    resultado = usuarios.generar_acceso(ctx.boveda, ctx.padron, params["uid"], actor)
    ctx.boveda.commit()
    return 200, resultado


@ruta("GET", "/usuarios/auditoria", "gestionar_usuarios", requisito="R2.12")
def auditoria_usuarios(ctx, actor, params, cuerpo, consulta):
    return 200, {
        **usuarios.historial(
            ctx.boveda, consulta.get("uid"),
            min(_entero(consulta.get("limite"), 200) or 200, 1000),
        ),
        # El catálogo viaja con la auditoría para que la pantalla pueda
        # explicar qué significa cada acción sin repetirlo del lado del
        # navegador.
        "acciones": usuarios.acciones_auditables(ctx.boveda),
    }


# ════════════════════════════════════════════════════════════════════
#  Ingesta diferida — ver el avance y recuperar lo que falló
# ════════════════════════════════════════════════════════════════════

# ════════════════════════════════════════════════════════════════════
#  Fase 7 — estadísticas, columnas y la ficha desde un resultado
# ════════════════════════════════════════════════════════════════════

@ruta("GET", "/estadisticas", "leer", requisito="R7.5")
def ver_estadisticas(ctx, actor, params, cuerpo, consulta):
    """Los números de los dos stores, sin pedir parámetros.

    Son agregados: esta pantalla no muestra datos de ninguna persona en
    particular. Ver el detalle de alguien sigue siendo la ficha, que es lo
    que queda registrado.
    """
    return 200, estadisticas.todo(ctx.boveda, ctx.semantica)


@ruta("GET", "/estadisticas/sin-respuestas", "leer", requisito="R7.5")
def panelistas_sin_respuestas(ctx, actor, params, cuerpo, consulta):
    """El desglose del número que más se mira: quiénes son.

    Devuelve `id_persona`, no personas: es la misma lista seudónima que
    devuelve una consulta, y reidentificarla sigue siendo otra acción.
    """
    detalle = estadisticas.brecha(
        ctx.boveda, ctx.semantica,
        ejemplos=_entero(consulta.get("limite"), 500))
    return 200, detalle["panelistas_sin_respuestas"]


@ruta("GET", "/atributos/columnas", "leer", requisito="R7.4")
def columnas_disponibles(ctx, actor, params, cuerpo, consulta):
    """Qué atributos se pueden poner como columna de la lista de resultados.

    Los de categoría especial no están, y es a propósito: ver uno en una
    ficha no es lo mismo que verlos todos en una planilla.
    """
    return 200, {"items": atributos.columnas_ofrecibles(ctx.boveda) + [
        # R-ORG.5 — de qué estudio salió cada persona y, desde la 0026, de
        # qué tipo de datos y con qué modo de relevamiento. No son atributos:
        # salen del vínculo persona ↔ carga y de los datos de la carga, y por
        # eso no se puede filtrar ni fijar cuota con ellos. Solo se miran.
        {"clave": clave, "etiqueta": etiqueta, "tipo": "procedencia"}
        for clave, etiqueta in cargas.COLUMNAS_DE_PROCEDENCIA
    ] + [
        # R-TEM.6 — sobre qué temáticas respondió cada persona. Nunca lleva
        # una especial (ver `tematicas.columna_de_varias`).
        {"clave": tematicas.COLUMNA, "etiqueta": tematicas.ETIQUETA_COLUMNA,
         "tipo": "tematica"},
        # R-CLI.3 — para qué clientes participó. En pantalla; no va en
        # ninguna exportación (R-CLI.4).
        {"clave": clientes.COLUMNA, "etiqueta": clientes.ETIQUETA_COLUMNA,
         "tipo": "cliente"},
    ]}


@ruta("POST", "/resultados/atributos", "leer", requisito="R7.4")
def atributos_de_resultados(ctx, actor, params, cuerpo, consulta):
    """Los atributos de un conjunto de resultados, **en una sola consulta**.

    Agregar una columna no re-ejecuta la consulta semántica: se resuelve
    sobre los `id_persona` que ya están en pantalla. Y se resuelve de a
    todos: de a uno, una lista de 200 dispara 200 consultas.
    """
    ids = (cuerpo or {}).get("ids_persona") or []
    valores = atributos.valores_de_varias(ctx.boveda, ids)
    # R-ORG.5 — la procedencia (estudio, tipo de datos, modo) como columnas
    # de más. Va en la misma llamada: sigue siendo una sola ida a la base por
    # tanda de resultados.
    for id_persona, columnas in cargas.origen_de_varias(ctx.boveda, ids).items():
        valores.setdefault(id_persona, {}).update(columnas)
    # R-TEM.6 — las temáticas, sin las especiales, en la misma ida.
    for id_persona, columnas in tematicas.columna_de_varias(ctx.boveda, ids).items():
        valores.setdefault(id_persona, {}).update(columnas)
    # R-CLI.3 — los clientes, en la misma ida.
    for id_persona, columnas in clientes.columna_de_varias(ctx.boveda, ids).items():
        valores.setdefault(id_persona, {}).update(columnas)
    return 200, {"items": valores}


@ruta("GET", "/mi/preferencias", "leer", requisito="R7.4")
def mis_preferencias(ctx, actor, params, cuerpo, consulta):
    ficha_usuario = ctx.padron.leer_ficha(actor.uid) or {}
    return 200, {"columnas_resultado": ficha_usuario.get("columnas_resultado") or []}


@ruta("PUT", "/mi/preferencias", "leer", requisito="R7.4")
def guardar_mis_preferencias(ctx, actor, params, cuerpo, consulta):
    """La selección de columnas, que se recuerda de una consulta a la otra.

    Va en la ficha del usuario y se escribe con `merge`: la preferencia de
    una pantalla no puede pisar el rol de nadie.
    """
    columnas = [str(c) for c in ((cuerpo or {}).get("columnas_resultado") or [])]
    ctx.padron.escribir_ficha(actor.uid, {"columnas_resultado": columnas})
    return 200, {"columnas_resultado": columnas}


# ════════════════════════════════════════════════════════════════════
#  Fase 7 — la ficha del panelista desde un resultado
# ════════════════════════════════════════════════════════════════════

@ruta("GET", "/panelistas/<id_persona>/ficha", "leer", requisito="R7.3")
def ficha_seudonima(ctx, actor, params, cuerpo, consulta):
    """Los atributos de la persona, **sin un solo dato identificatorio**.

    Permiso `leer` y no uno nuevo: es la misma información demográfica que
    ya devuelve una consulta con filtros, vista de a una persona. Lo que
    sigue necesitando una acción deliberada —y queda registrado— es ver
    quién es: eso es reidentificar, y no pasa por acá.
    """
    salida = ficha.seudonima(
        ctx.boveda, params["id_persona"], momento=consulta.get("momento"))
    # R7.3 — la evidencia del resultado que se está mirando. Llega como los
    # `respuesta_id` que ya trae el ranking (`?respuestas=12,34`); sin ellos
    # la ficha es solo la de la persona y no abre el store semántico.
    ids = ficha.ids_de_evidencia(consulta.get("respuestas"))
    if ids:
        salida["evidencia"] = ficha.evidencia(
            ctx.semantica, params["id_persona"], ids)
    # R-LN.2 — la marca, y el motivo para quien puede verlo. Es desde esta
    # ficha que se agrega a alguien visto en un resultado (R-LN.1).
    salida["lista_negra"] = lista_negra.marcar(
        ctx.boveda, [{"id_persona": params["id_persona"]}],
        con_motivo=actor.puede("ver_lista_negra"))[0]["lista_negra"]
    return 200, salida


@ruta("GET", "/panelistas/<id_persona>/respuestas", "leer", requisito="R7.6")
def respuestas_del_panelista(ctx, actor, params, cuerpo, consulta):
    """Qué respondió esta persona, de qué estudio y cuándo.

    **Esto cruza los dos stores a propósito** y por eso deja rastro: la
    arquitectura los mantiene separados para que nadie vea identidad y
    contenido juntos por accidente, y esta pantalla los junta porque operar
    lo necesita. El registro usa su motivo propio
    (`respuestas_panelista`), que lo distingue de reidentificar un contacto.
    """
    return 200, ficha.respuestas_con_registro(
        ctx.boveda, ctx.semantica, params["id_persona"], actor=actor,
        ref_estudio=(consulta.get("ref_estudio") or None),
        busqueda=consulta.get("q"),
        pagina=_entero(consulta.get("pagina"), 1),
        tamano=_entero(consulta.get("tamano"), ficha.PAGINA_POR_DEFECTO))


@ruta("GET", "/panelistas/<id_persona>/respuestas/estudios", "leer",
      requisito="R7.6")
def estudios_del_panelista(ctx, actor, params, cuerpo, consulta):
    """Los estudios donde esta persona tiene respuestas, para el filtro.

    Sin registro: es un conteo por estudio, no el contenido. Lo que se
    audita es ver qué respondió, no saber que respondió algo.
    """
    return 200, {"items": ficha.estudios_con_respuestas(
        ctx.semantica, params["id_persona"])}


@ruta("GET", "/ingestas", "leer", requisito="R-ASYNC.3")
def listar_ingestas(ctx, actor, params, cuerpo, consulta):
    """Las cargas recientes, opcionalmente las de un destino.

    Es lo que deja volver a la pantalla y encontrar la carga de ayer: el
    estado vive en la base, no en la pestaña que la lanzó.
    """
    return 200, {"items": diferida.listar(
        ctx.boveda,
        destino_tipo=consulta.get("destino_tipo"),
        destino_id=_entero(consulta.get("destino_id")),
        limite=_entero(consulta.get("limite"), 20))}


@ruta("GET", "/ingestas/<trabajo_id>", "leer", requisito="R-ASYNC.3")
def ver_ingesta(ctx, actor, params, cuerpo, consulta):
    """El avance de una carga, con sus lotes si se piden.

    Sale de la base, así que sobrevive a un refresco del navegador y a que
    la pestaña se haya cerrado hace una hora.
    """
    return 200, diferida.estado(
        ctx.boveda, _entero(params["trabajo_id"]),
        con_lotes=_bandera(consulta.get("lotes")))


@ruta("POST", "/ingestas/<trabajo_id>/reintentar", "ingestar",
      requisito="R-ASYNC.4")
def reintentar_ingesta(ctx, actor, params, cuerpo, consulta):
    """Vuelve a encolar los lotes fallidos. Sin rehacer la carga completa.

    Reprocesar un lote es seguro porque la ingesta es idempotente: el upsert
    por `(individuo, pregunta)`, la membresía por `(panel, persona)` y la
    participación por `(encuesta, persona)`. Lo que entró no se duplica.
    """
    return 200, diferida.reintentar(
        ctx.boveda, _entero(params["trabajo_id"]),
        indice=_entero((cuerpo or {}).get("indice")),
        encolador=ctx.encolador)


@ruta("POST", "/ingestas/<trabajo_id>/detener", "ingestar", requisito="R-CAN-C.4")
def detener_ingesta(ctx, actor, params, cuerpo, consulta):
    """Detiene una ingesta encolada o procesando: los lotes pendientes
    quedan cancelados, el que está en curso termina, y el trabajo queda
    `detenida` (no bloquea una ingesta nueva para el mismo destino)."""
    return 200, diferida.detener(ctx.boveda, _entero(params["trabajo_id"]),
                                 actor=actor)


@ruta("POST", "/ingestas/<trabajo_id>/reanudar", "ingestar", requisito="R-CAN-C.4")
def reanudar_ingesta(ctx, actor, params, cuerpo, consulta):
    """Vuelve a encolar los lotes cancelados de una ingesta detenida."""
    return 200, diferida.reanudar(ctx.boveda, _entero(params["trabajo_id"]),
                                  encolador=ctx.encolador)


def _exigir_permiso_del_trabajo(ctx, actor, trabajo_id):
    """Intervenir un envío es de quien envía (`enviar_mensajes`); una
    ingesta, de quien ingesta. La ruta exige `ingestar`; esto agrega el
    permiso del envío cuando el trabajo es uno."""
    from . import mensajes

    fila = db.una(ctx.boveda, "select plan->>'operacion' as operacion from ingesta_trabajo "
                              " where id = %s", (trabajo_id,))
    if fila and fila["operacion"] == mensajes.OPERACION:
        actor.exigir("enviar_mensajes")


@ruta("POST", "/ingestas/<trabajo_id>/trabado/reanudar", "ingestar", requisito="R-ENV.2")
def reanudar_trabado(ctx, actor, params, cuerpo, consulta):
    """D101 · R-ENV.2 — un trabajo sin progreso: vuelve a encolar los lotes
    que faltan. Un envío no le repite el mensaje a quien ya tiene registro.
    Queda registrado quién y cuándo."""
    trabajo_id = _entero(params["trabajo_id"])
    _exigir_permiso_del_trabajo(ctx, actor, trabajo_id)
    return 200, diferida.reanudar_trabado(ctx.boveda, trabajo_id, actor=actor,
                                          encolador=ctx.encolador)


@ruta("POST", "/ingestas/<trabajo_id>/trabado/cerrar", "ingestar", requisito="R-ENV.2")
def cerrar_trabado(ctx, actor, params, cuerpo, consulta):
    """D101 · R-ENV.2 — un trabajo sin progreso: los lotes que faltan quedan
    fallidos y el trabajo, cerrado con errores. Queda registrado."""
    trabajo_id = _entero(params["trabajo_id"])
    _exigir_permiso_del_trabajo(ctx, actor, trabajo_id)
    return 200, diferida.cerrar_trabado(ctx.boveda, trabajo_id, actor=actor)


@ruta("GET", "/diagnostico/esquema", "leer")
def diagnostico_esquema(ctx, actor, params, cuerpo, consulta):
    """Qué migraciones están aplicadas en cada store y cuáles faltan.

    Las migraciones se aplican a mano contra cada instancia de Cloud SQL, así
    que una que no se aplicó no se nota hasta que alguien usa la pantalla que
    la necesitaba. Esta ruta lo hace visible antes de eso.
    """
    estado = esquema.revisar_stores(
        ctx.boveda, ctx.semantica,
        dims_proveedor=getattr(ctx.embeddings, "dims", None))
    return (200 if estado["completo"] else 500), estado


@ruta("GET", "/diagnostico/sav", "leer", requisito="R3.9")
def diagnostico_sav(ctx, actor, params, cuerpo, consulta):
    """Si la función puede leer `.sav`, y si no, qué paquete le falta.

    Mismo problema que el diagnóstico de esquema, en otra capa: la ingesta
    por SAV depende de dos paquetes que el despliegue puede no haber
    instalado, y eso no se nota hasta que alguien sube un archivo.
    """
    estado = sav.diagnostico()
    return (200 if estado["puede_leer_sav"] else 500), estado


# ════════════════════════════════════════════════════════════════════
#  Fase 3 · 3A — Salud del panel accionable
# ════════════════════════════════════════════════════════════════════

@ruta("POST", "/encuestas/<encuesta_id>/muestreo", "muestrear", requisito="R3.1")
def proponer_muestreo(ctx, actor, params, cuerpo, consulta):
    """Propone a quién invitar. No convoca: la propuesta se confirma aparte."""
    encuestas.exigir_de_panel(ctx.boveda, int(params["encuesta_id"]))
    return 200, muestreo.proponer(
        ctx.boveda, int(params["encuesta_id"]),
        dimension=(cuerpo.get("dimension") or "sexo"),
        cantidad=cuerpo.get("cantidad", 100),
        estado=cuerpo.get("estado_membresia", "activo"),
    )


@ruta("GET", "/paneles/<panel_id>/umbrales-fatiga", "leer", requisito="R3.1")
def ver_umbrales(ctx, actor, params, cuerpo, consulta):
    return 200, muestreo.obtener_umbrales(ctx.boveda, int(params["panel_id"]))


@ruta("PUT", "/paneles/<panel_id>/umbrales-fatiga", "muestrear", requisito="R3.1")
def guardar_umbrales(ctx, actor, params, cuerpo, consulta):
    return 200, muestreo.guardar_umbrales(
        ctx.boveda, int(params["panel_id"]), cuerpo, actor
    )


@ruta("POST", "/encuestas/<encuesta_id>/calidad", "ingestar", requisito="R3.2")
def correr_calidad(ctx, actor, params, cuerpo, consulta):
    return 200, calidad.correr(
        ctx.boveda, ctx.semantica, int(params["encuesta_id"]), actor=actor
    )


@ruta("PATCH", "/participacion/<participacion_id>/calidad", "revisar_calidad",
      requisito="R3.2")
def revisar_calidad(ctx, actor, params, cuerpo, consulta):
    """Revierte o confirma una marca automática, con registro de quién."""
    return 200, calidad.revisar(
        ctx.boveda, int(params["participacion_id"]),
        (cuerpo.get("calidad_estado") or "").strip(), actor,
        motivo=cuerpo.get("motivo"),
    )


@ruta("GET", "/panelistas/<id_persona>/puntos", "leer", requisito="R3.3")
def ver_puntos(ctx, actor, params, cuerpo, consulta):
    return 200, puntos.estado_de_cuenta(ctx.boveda, params["id_persona"])


@ruta("POST", "/puntos/liquidar", "gamificacion", requisito="R3.4")
def liquidar_puntos(ctx, actor, params, cuerpo, consulta):
    encuesta_id = cuerpo.get("encuesta_id")
    if not encuesta_id:
        raise DatosInvalidos("Hace falta el id de la encuesta a liquidar.")
    return 200, puntos.liquidar(
        ctx.boveda, int(encuesta_id), cuerpo.get("ids_persona"), actor
    )


@ruta("POST", "/puntos/ajustar", "gamificacion", requisito="R3.3")
def ajustar_puntos(ctx, actor, params, cuerpo, consulta):
    return 200, puntos.ajustar(
        ctx.boveda, cuerpo.get("id_persona"), cuerpo.get("puntos"),
        cuerpo.get("motivo"), actor,
    )


@ruta("POST", "/puntos/vencer", "gamificacion", requisito="R3.3")
def vencer_puntos(ctx, actor, params, cuerpo, consulta):
    """Descuenta los lotes vencidos. Es idempotente: correrlo dos veces no
    descuenta dos veces, porque el lote queda marcado."""
    return 200, puntos.vencer(ctx.boveda, cuerpo.get("id_persona"))


@ruta("GET", "/premios", "leer", requisito="R3.5")
def listar_premios(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": premios.listar_premios(
        ctx.boveda, consulta.get("disponibles") in ("1", "true", "si")
    )}


@ruta("POST", "/premios", "gamificacion", requisito="R3.5")
def crear_premio(ctx, actor, params, cuerpo, consulta):
    return 201, premios.crear_premio(ctx.boveda, cuerpo)


@ruta("PATCH", "/premios/<premio_id>", "gamificacion", requisito="R3.5")
def editar_premio(ctx, actor, params, cuerpo, consulta):
    return 200, premios.editar_premio(ctx.boveda, int(params["premio_id"]), cuerpo)


@ruta("GET", "/canjes", "leer", requisito="R3.5")
def listar_canjes(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": premios.listar_canjes(
        ctx.boveda, consulta.get("id_persona"), consulta.get("estado")
    )}


@ruta("POST", "/canjes", "gamificacion", requisito="R3.5")
def crear_canje(ctx, actor, params, cuerpo, consulta):
    id_persona = cuerpo.get("id_persona")
    premio_id = cuerpo.get("premio_id")
    if not id_persona or not premio_id:
        raise DatosInvalidos("El canje necesita id_persona y premio_id.")
    return 201, premios.canjear(ctx.boveda, id_persona, int(premio_id), actor)


@ruta("PATCH", "/canjes/<canje_id>", "gamificacion", requisito="R3.5")
def resolver_canje(ctx, actor, params, cuerpo, consulta):
    return 200, premios.resolver(
        ctx.boveda, int(params["canje_id"]), (cuerpo.get("estado") or "").strip(),
        actor, nota=cuerpo.get("nota"),
    )


@ruta("GET", "/paneles/<panel_id>/bonos", "leer", requisito="R3.6")
def listar_bonos(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": puntos.listar_bonos(
        ctx.boveda, int(params["panel_id"]),
        consulta.get("vigentes") in ("1", "true", "si"),
    )}


@ruta("POST", "/paneles/<panel_id>/bonos", "gamificacion", requisito="R3.6")
def crear_bono(ctx, actor, params, cuerpo, consulta):
    return 201, puntos.crear_bono(
        ctx.boveda, int(params["panel_id"]), (cuerpo.get("dimension") or "").strip(),
        cuerpo.get("categoria"), cuerpo.get("puntos_extra"),
        hasta=cuerpo.get("hasta"), actor=actor,
    )


# ════════════════════════════════════════════════════════════════════
#  Fase 3 · 3B — Crecimiento
# ════════════════════════════════════════════════════════════════════

# `permiso=None` significa que la ruta no exige rol. En estas dos es
# deliberado y es lo que pide R3.7: la landing es pública. `main.py` las
# deja pasar sin token; ninguna de las dos lee ni devuelve datos de otros
# panelistas.
@ruta("GET", "/inscripciones/formulario", None, requisito="R3.7")
def formulario_inscripcion(ctx, actor, params, cuerpo, consulta):
    return 200, inscripciones.formulario(ctx.boveda)


@ruta("POST", "/inscripciones", None, requisito="R3.7")
def inscribirse(ctx, actor, params, cuerpo, consulta):
    """Recibe una inscripción del formulario público.

    Responde siempre lo mismo ante un envío válido: decir «ya estás
    inscripto» convertiría el formulario en un oráculo para averiguar quién
    es panelista probando documentos.
    """
    return 201, inscripciones.inscribir(ctx.boveda, cuerpo)


@ruta("POST", "/inscripciones/verificacion", None, requisito="R4.3")
def pedir_verificacion(ctx, actor, params, cuerpo, consulta):
    """R4.3 — emite el código de un solo uso que verifica un contacto.

    El desafío anti-automatización se valida **acá** y no al inscribir: el
    envío de códigos es lo que cuesta plata y lo que puede molestar a un
    tercero, así que es lo que hay que proteger.
    """
    # El cuerpo puede declarar un origen —lo usan las pruebas y el
    # emulador—, pero lo que vale en producción es el que `main.py` derivó
    # de los headers: si el límite se contara por un campo que manda el
    # cliente, bastaría con cambiarlo en cada intento.
    origen = ctx.origen or (cuerpo.get("origen_ip") or "").strip() or None
    desafio.validar(cuerpo.get("desafio_token"), origen=origen)
    return 200, verificacion_contacto.pedir_codigo(
        ctx.boveda, cuerpo.get("canal"), cuerpo.get("destino"), origen=origen)


@ruta("POST", "/inscripciones/verificacion/comprobar", None, requisito="R4.3")
def comprobar_verificacion(ctx, actor, params, cuerpo, consulta):
    return 200, verificacion_contacto.verificar(
        ctx.boveda, cuerpo.get("canal"), cuerpo.get("destino"),
        cuerpo.get("codigo"))


@ruta("GET", "/inscripciones", "aprobar_inscripciones", requisito="R3.7")
def listar_inscripciones(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": inscripciones.listar(
        ctx.boveda, consulta.get("estado", "pendiente")
    )}


@ruta("GET", "/inscripciones/<inscripcion_id>", "aprobar_inscripciones",
      requisito="R4.3")
def ver_inscripcion(ctx, actor, params, cuerpo, consulta):
    """La inscripción con sus **candidatos parecidos** (R4.3): quien aprueba
    los ve sin tener que buscarlos a mano, que es la única forma de que
    efectivamente los mire."""
    return 200, inscripciones.obtener(ctx.boveda, _entero(params["inscripcion_id"]))


@ruta("POST", "/inscripciones/<inscripcion_id>/aprobar", "aprobar_inscripciones",
      requisito="R3.7")
def aprobar_inscripcion(ctx, actor, params, cuerpo, consulta):
    return 200, inscripciones.aprobar(
        ctx.boveda, int(params["inscripcion_id"]), actor,
        panel_id=cuerpo.get("panel_id"),
        # R4.3 — la fusión con un candidato parecido la declara quien aprueba.
        # El sistema no la decide solo: un homónimo fusionado no se deshace.
        id_persona=cuerpo.get("id_persona"),
    )


@ruta("POST", "/inscripciones/<inscripcion_id>/rechazar", "aprobar_inscripciones",
      requisito="R3.7")
def rechazar_inscripcion(ctx, actor, params, cuerpo, consulta):
    return 200, inscripciones.rechazar(
        ctx.boveda, int(params["inscripcion_id"]), actor, cuerpo.get("motivo")
    )


@ruta("GET", "/textos-consentimiento", "leer", requisito="R3.7")
def listar_textos(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": inscripciones.listar_textos(
        ctx.boveda, consulta.get("finalidad")
    )}


@ruta("POST", "/textos-consentimiento", "publicar_consentimiento", requisito="R3.7")
def publicar_texto(ctx, actor, params, cuerpo, consulta):
    return 201, inscripciones.publicar_texto(
        ctx.boveda, (cuerpo.get("finalidad") or "contacto_participacion"),
        cuerpo.get("version"), cuerpo.get("cuerpo"), actor,
    )


# ════════════════════════════════════════════════════════════════════
#  Fase 3 · 3C — Fricción operativa
# ════════════════════════════════════════════════════════════════════


def _claves_del_catalogo(ctx):
    """Las claves de los atributos activos (R3.14), para sugerir el marcado."""
    return [a["clave"] for a in atributos.listar(
        ctx.boveda, solo_activos=True, con_categorias=False)]


# ════════════════════════════════════════════════════════════════════
#  R3.13 — Cargar panelistas sin asociarlos a un panel
# ════════════════════════════════════════════════════════════════════
#
# Mismo permiso que la ingesta desde encuesta: es la misma operación —
# incorporar individuos y respuestas—, solo que sin panel.

@ruta("POST", "/cargas", "ingestar", requisito="R3.13")
def crear_carga(ctx, actor, params, cuerpo, consulta):
    """Abre una carga y devuelve su `ref_estudio`, que es lo que la ata a su
    cuestionario del lado semántico."""
    # R-PAR.2 (D96) — la carga desde Panelistas crea su encuesta: la fecha
    # de campo es obligatoria, como en «Nueva encuesta».
    encuestas.exigir_fecha_de_campo(cuerpo.get("fecha_estudio"), "fecha_estudio")
    # D92 · R-CAN-C.3 — cada carga nueva limpia las provisorias abandonadas.
    limpieza = cargas.limpiar_provisorias(ctx.boveda, actor=actor)
    carga = cargas.crear(
        ctx.boveda, cuerpo.get("nombre"), cuerpo.get("descripcion"), actor,
        # R-ORG.4 — los datos del estudio, en la carga y no en cada persona.
        fecha_estudio=cuerpo.get("fecha_estudio"),
        publico_objetivo=cuerpo.get("publico_objetivo"),
        # boveda/0026 — una carga nueva declara de qué tipo de datos sale y
        # cómo se relevaron. Llegan a cada panelista por el vínculo.
        tipo_datos_origen=cuerpo.get("tipo_datos_origen"),
        tipo_datos_origen_otro=cuerpo.get("tipo_datos_origen_otro"),
        modo_relevamiento=cuerpo.get("modo_relevamiento"),
        modo_relevamiento_otro=cuerpo.get("modo_relevamiento_otro"),
        exigir_origen=True,
        # R-CLI.1 — para quién se hizo el estudio, al abrir la carga.
        clientes=cuerpo.get("clientes"),
        # R-AU.3 — los mismos datos del estudio que «Nueva encuesta».
        url_alchemer=cuerpo.get("url_alchemer"),
        # D92 · R-CAN-C.1 — la carga y su encuesta automática nacen
        # provisorias: cancelar las borra, confirmar las confirma.
        provisoria=True)
    salida = {**carga, "limpieza": limpieza}
    if cuerpo.get("alchemer_id"):
        # R-ALC.2 (D97) — la encuesta automática, vinculada a la de Alchemer.
        salida["alchemer"] = alchemer.vincular(ctx.boveda, carga["encuesta_id"],
                                               cuerpo["alchemer_id"],
                                               enlace_id=cuerpo.get("alchemer_enlace_id"))
    ctx.boveda.commit()
    return 201, salida


@ruta("GET", "/cargas", "leer", requisito="R3.13, R-ORG.5, R-CAR.1")
def listar_cargas(ctx, actor, params, cuerpo, consulta):
    """Las cargas con los datos del estudio, cuántas personas creó y
    reutilizó cada una y sus temáticas. Es lo que arma los selectores por
    nombre y fecha, y la sección Cargas (R-CAR.1), que filtra por temática
    (`tematica_id`) y busca por nombre (`q`).

    `opciones` son los vocabularios de tipo de datos y modo de relevamiento:
    la pantalla los recibe de acá en vez de tener su propia copia."""
    return 200, {"items": cargas.listar(
                     ctx.boveda, busqueda=consulta.get("q"),
                     tematica_id=_entero(consulta.get("tematica_id"))),
                 "opciones": cargas.opciones()}


@ruta("GET", "/cargas/<carga_id>", "leer", requisito="R-ORG.4, R-CAR.2")
def ver_carga(ctx, actor, params, cuerpo, consulta):
    """El detalle de una carga: sus atributos, creados y reutilizados y sus
    temáticas. Los panelistas **no** vienen acá: la pantalla los pide a
    `GET /panelistas?carga_id=…`, la misma ruta y el mismo permiso que la
    sección Panelistas. Una segunda ruta que listara personas tendría que
    volver a demostrar que no muestra más de lo que esa muestra."""
    return 200, cargas.obtener(ctx.boveda, _entero(params["carga_id"]))


@ruta("GET", "/cargas/<carga_id>/reutilizados", "leer", requisito="R-CAR.3")
def desglose_de_reutilizados(ctx, actor, params, cuerpo, consulta):
    """De qué otras cargas vienen los reutilizados, con cuántos de cada una,
    y cuántos no venían de ninguna (landing, alta manual o encuesta). Son
    conteos: no lista a nadie."""
    return 200, cargas.reutilizados(ctx.boveda, _entero(params["carga_id"]))


# ── R-CLI · Clientes ─────────────────────────────────────────────────

@ruta("GET", "/clientes", "leer", requisito="R-CLI.1")
def listar_clientes(ctx, actor, params, cuerpo, consulta):
    """El vocabulario de clientes, para autocompletar al cargar o editar una
    carga y al filtrar una consulta. Confidencial: no es parte de la
    superficie de COLOQUIO ni del portal (R-CLI.4)."""
    return 200, {"items": clientes.listar(
        ctx.boveda, busqueda=consulta.get("q"),
        limite=_entero(consulta.get("limite"), 50))}


# ── R-TEM · Temáticas incorporadas ──────────────────────────────────

@ruta("GET", "/tematicas", "leer", requisito="R-TEM.4")
def listar_tematicas(ctx, actor, params, cuerpo, consulta):
    """El vocabulario de temáticas, con cuántas cargas usa cada una: el
    autocompletado del editor y el filtro del listado de cargas."""
    return 200, {"items": tematicas.listar(ctx.boveda)}


# ── R-TEM.7 a R-TEM.14 · La taxonomía y el filtro ───────────────────

@ruta("GET", "/tematicas/taxonomia", "leer", requisito="R-TEM.7, R-TEM.8")
def ver_taxonomia(ctx, actor, params, cuerpo, consulta):
    """La taxonomía guardada: áreas con sus temáticas y las sin área, con
    cargas y personas. Solo lee: no llama a Claude ni cambia nada."""
    return 200, taxonomia.listar(
        ctx.boveda, incluir_especiales=actor.puede("tematicas_especiales"))


@ruta("POST", "/tematicas/taxonomia/propuesta", "gestionar_taxonomia",
      requisito="R-TEM.8")
def proponer_taxonomia(ctx, actor, params, cuerpo, consulta):
    """R-TEM.8 — una llamada a Claude: áreas para las temáticas sin área.
    No guarda nada: la pantalla la muestra para revisar y confirmar."""
    return 200, taxonomia.proponer_arranque(ctx.boveda, ctx.proponente_tematicas)


@ruta("PUT", "/tematicas/taxonomia", "gestionar_taxonomia", requisito="R-TEM.8")
def guardar_taxonomia(ctx, actor, params, cuerpo, consulta):
    """R-TEM.8 — guarda la taxonomía que confirmó el analista (solo ubica
    temáticas sin área) y la registra."""
    salida = taxonomia.guardar_arranque(
        ctx.boveda, cuerpo.get("areas"), actor=actor,
        puede_desmarcar=actor.puede("gestionar_atributos"))
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/tematicas/taxonomia/reorganizacion", "gestionar_taxonomia",
      requisito="R-TEM.10")
def proponer_reorganizacion(ctx, actor, params, cuerpo, consulta):
    """R-TEM.10 — Claude propone operaciones sobre la taxonomía. No aplica
    ninguna: cada una se aprueba por separado."""
    return 200, taxonomia.proponer_reorganizacion(
        ctx.boveda, ctx.proponente_tematicas)


@ruta("POST", "/tematicas/taxonomia/operaciones", "gestionar_taxonomia",
      requisito="R-TEM.10, R-TEM.11")
def aplicar_operacion_de_taxonomia(ctx, actor, params, cuerpo, consulta):
    """Aplica **una** operación aprobada (propuesta o del analista) y la
    registra. Una fusión de temáticas abre el store semántico para
    recalcular las de los panelistas de las cargas afectadas."""
    operacion = cuerpo.get("operacion") or cuerpo
    salida = taxonomia.aplicar(
        ctx.boveda, operacion, actor=actor,
        conn_semantica=(ctx.semantica
                        if operacion.get("tipo") == taxonomia.FUSIONAR_TEMATICAS
                        else None),
        puede_desmarcar=actor.puede("gestionar_atributos"))
    ctx.boveda.commit()
    return 200, salida


@ruta("GET", "/tematicas/taxonomia/cambios", "leer", requisito="R-TEM.10")
def cambios_de_taxonomia(ctx, actor, params, cuerpo, consulta):
    """Quién cambió qué en la taxonomía, y cuándo."""
    return 200, {"items": taxonomia.historial(
        ctx.boveda, _entero(consulta.get("limite"), 50))}


@ruta("GET", "/tematicas/filtro", "leer", requisito="R-TEM.12, R-TEM.14")
def filtro_de_tematicas(ctx, actor, params, cuerpo, consulta):
    """Lo que ofrece el filtro: por área, con cuántas **personas** tienen
    cada temática, y sin las que no tiene nadie. Las especiales, solo con el
    permiso. Solo lee lo guardado."""
    return 200, taxonomia.filtro(
        ctx.boveda, incluir_especiales=actor.puede("tematicas_especiales"))


@ruta("GET", "/tematicas/sin-personas", "leer", requisito="R-TEM.14")
def tematicas_sin_personas(ctx, actor, params, cuerpo, consulta):
    """Las temáticas de cada carga que no tiene nadie: candidatas a
    quitar."""
    return 200, {"items": taxonomia.sin_personas(ctx.boveda)}


@ruta("PUT", "/cargas/<carga_id>/tematicas", "ingestar",
      requisito="R-TEM.4, R-TEM.6")
def guardar_tematicas_de_carga(ctx, actor, params, cuerpo, consulta):
    """Deja a la carga con la lista de temáticas que eligió el analista, con
    las preguntas que sustentan cada una y su marca de especial.

    Es el único camino que las escribe: al confirmar una carga nueva y al
    editarlas después. Mismo permiso que corregir los datos del estudio;
    quitarle la marca de especial a una temática exige además el de los
    atributos de categoría especial.

    R-TEM.6 — y recalcula las temáticas de los panelistas de la carga, que
    es lo que abre el store semántico: solo para leer qué preguntas
    respondió cada `id_persona`. Para una carga anterior a las temáticas, es
    el cálculo inicial."""
    salida = tematicas.guardar(
        ctx.boveda, _entero(params["carga_id"]), cuerpo.get("tematicas"),
        conn_semantica=ctx.semantica,
        puede_desmarcar=actor.puede("gestionar_atributos"))
    ctx.boveda.commit()
    return 200, {"tematicas": salida}


@ruta("GET", "/cargas/<carga_id>/tematicas", "leer", requisito="R-TEM.6")
def tematicas_de_carga(ctx, actor, params, cuerpo, consulta):
    """Las temáticas de la carga y las preguntas que se les pueden asociar:
    las que la carga tiene en el store semántico, solo código y texto. Es lo
    que necesita el editor del detalle para corregir qué preguntas sustentan
    cada temática."""
    carga = cargas.obtener(ctx.boveda, _entero(params["carga_id"]))
    return 200, {"tematicas": carga["tematicas"],
                 "preguntas": tematicas.preguntas_guardadas(
                     ctx.semantica, carga["ref_estudio"])}


@ruta("POST", "/cargas/<carga_id>/tematicas/propuesta", "ingestar",
      requisito="R-TEM.5")
def proponer_tematicas_de_carga(ctx, actor, params, cuerpo, consulta):
    """R-TEM.5 — propone temáticas para una carga ya confirmada, con las
    preguntas que ya están guardadas (por su `ref_estudio`). No vuelve a
    subir el archivo y **no aplica nada**: la propuesta pasa por la misma
    revisión que en una carga nueva, y lo que se guarda es lo que el
    analista confirme con `PUT /cargas/<id>/tematicas`."""
    carga = cargas.obtener(ctx.boveda, _entero(params["carga_id"]))
    preguntas = tematicas.preguntas_guardadas(ctx.semantica, carga["ref_estudio"])
    salida = tematicas.proponer(ctx.boveda, ctx.proponente_tematicas, preguntas)
    salida["actuales"] = carga["tematicas"]
    return 200, salida


@ruta("GET", "/cargas/<carga_id>/canales", "leer", requisito="R-CAN.2")
def canales_de_carga(ctx, actor, params, cuerpo, consulta):
    """Los canales que se declararon para la gente de la carga (al cargarla o
    después), quién, cuándo y con qué texto; y los textos que se ofrecen."""
    carga_id = _entero(params["carga_id"])
    cargas.obtener(ctx.boveda, carga_id)
    return 200, {"historial": canales_carga.historial(ctx.boveda, carga_id),
                 "textos": canales_carga.textos_disponibles(ctx.boveda),
                 "canales": canales_carga.ETIQUETAS,
                 "motivos": canales_carga.MOTIVOS}


@ruta("POST", "/cargas/<carga_id>/canales", "gestionar_canales", requisito="R-CAN.2, R-CAN.3")
def registrar_canales_de_carga(ctx, actor, params, cuerpo, consulta):
    """R-CAN.2 — «Registrar canales aceptados» para todas las personas de una
    carga ya hecha: `canales` (`{canal: versión del texto}`). Con
    `solo_revisar`, la vista previa de la misma ruta. Quien revocó el canal no
    se toca (R-CAN.3). Queda auditado."""
    cuerpo = cuerpo or {}
    salida = canales_carga.registrar_en_bloque(
        ctx.boveda, _entero(params["carga_id"]), cuerpo.get("canales"), actor=actor,
        solo_revisar=_revision_pedida(cuerpo))
    if not salida["solo_revisar"]:
        ctx.boveda.commit()
    return 200, salida


@ruta("PATCH", "/cargas/<carga_id>", "ingestar", requisito="R-ORG.4")
def editar_carga(ctx, actor, params, cuerpo, consulta):
    """Corrige los datos del estudio. Se refleja en todas las fichas que
    provienen de esa carga sin tocar ninguna persona.

    La fecha del estudio, además, se lleva al cuestionario del store
    semántico: es la que muestran las respuestas en la ficha."""
    cuerpo = cuerpo or {}
    salida = cargas.editar(
        ctx.boveda, _entero(params["carga_id"]), cuerpo,
        conn_semantica=ctx.semantica if "fecha_estudio" in cuerpo else None)
    ctx.boveda.commit()
    if "fecha_estudio" in cuerpo:
        ctx.semantica.commit()
    return 200, salida


@ruta("POST", "/cargas/<carga_id>/cancelar", "ingestar", requisito="R-CAN-C.2")
def cancelar_carga(ctx, actor, params, cuerpo, consulta):
    """«Cancelar» o cerrar el modal antes de confirmar: borra la carga
    provisoria y su encuesta automática provisoria. Seguro de repetir; una
    carga ya confirmada no se toca (se borra con su borrado, R-EU.10)."""
    salida = cargas.cancelar_provisoria(ctx.boveda, _entero(params["carga_id"]))
    ctx.boveda.commit()
    return 200, salida


@ruta("GET", "/cumplimiento/provisorias", "cumplimiento", requisito="R-CAN-C.3")
def ver_limpiezas_de_provisorias(ctx, actor, params, cuerpo, consulta):
    """Las últimas limpiezas de cargas provisorias abandonadas —cuántas y
    cuándo— y cuántas provisorias hay hoy."""
    return 200, cargas.limpiezas(ctx.boveda)


@ruta("POST", "/cumplimiento/provisorias/limpieza", "cumplimiento",
      requisito="R-CAN-C.3")
def limpiar_provisorias(ctx, actor, params, cuerpo, consulta):
    """Dispara a mano la limpieza que corre al iniciar cada carga."""
    salida = cargas.limpiar_provisorias(ctx.boveda, cargas.LIMPIEZA_MANUAL,
                                        actor=actor)
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/cargas/<carga_id>/borrado", "borrar_carga",
      requisito="PEDIDO celular · borrar una carga, R-EU.10")
def borrar_carga(ctx, actor, params, cuerpo, consulta):
    """Borra una carga con lo que trajo, o muestra qué haría.

    `solo_revisar: true` devuelve la vista previa —de la misma ruta que
    borra, como la revisión de una importación: un endpoint aparte empezaría
    igual y divergiría—. Sin eso, exige `confirmacion` con el nombre exacto
    de la carga y responde `202` con el trabajo diferido (o `200` si no
    había personas). Con un borrado a medias, lo reanuda. Qué se borra y qué
    no, en `cargas_borrado` (D78)."""
    cuerpo = cuerpo or {}
    return cargas_borrado.lanzar(
        ctx.boveda, ctx.semantica, _entero(params["carga_id"]),
        confirmacion=cuerpo.get("confirmacion"), actor=actor,
        encolador=ctx.encolador, solo_revisar=_revision_pedida(cuerpo),
        # R-EU.10 — dar de baja a las personas que la carga creó y no tienen
        # otra vida es una opción que se elige en la vista previa.
        dar_de_baja_creadas=bool(cuerpo.get("dar_de_baja_creadas")))


@ruta("POST", "/cargas/<carga_id>/analizar", "ingestar", requisito="R3.13")
def analizar_sav_de_carga(ctx, actor, params, cuerpo, consulta):
    """Mismo contrato que el análisis de R3.9: la pantalla es la misma."""
    cargas.obtener(ctx.boveda, _entero(params["carga_id"]))
    return 200, sav.analizar(_archivo_de(cuerpo), _claves_del_catalogo(ctx),
                             cuerpo.get("valores_no_respuesta"))


AVISO_SIN_PREGUNTAS_NUEVAS = (
    "Las preguntas de este archivo ya estaban en la encuesta: sus temáticas "
    "son las del estudio, y no hace falta proponer otras.")


def _propuesta_de_tematicas(ctx, carga, disponibles):
    """R-EU.2 — las temáticas se proponen **una vez por encuesta**, en su
    primera carga. Una carga posterior propone solo para las preguntas que
    trae nuevas, y devuelve las del estudio como punto de partida."""
    actuales = tematicas.de_encuesta(ctx.boveda, carga["encuesta_id"])
    ya_estaban = {p["codigo"] for p in tematicas.preguntas_guardadas(
        ctx.semantica, carga["ref_estudio"])}
    if not actuales and not ya_estaban:
        propuesta = tematicas.proponer(ctx.boveda, ctx.proponente_tematicas,
                                       disponibles)
    else:
        nuevas = [p for p in disponibles if p.get("codigo") not in ya_estaban]
        propuesta = (tematicas.proponer(ctx.boveda, ctx.proponente_tematicas, nuevas)
                     if nuevas else
                     {"estado": "sin_preguntas_nuevas",
                      "aviso": AVISO_SIN_PREGUNTAS_NUEVAS, "propuesta": []})
        propuesta["solo_preguntas_nuevas"] = True
        propuesta["preguntas_nuevas"] = [p.get("codigo") for p in nuevas]
    propuesta["actuales"] = actuales
    return propuesta


@ruta("POST", "/cargas/<carga_id>/ingesta", "ingestar",
      requisito="R3.13, R-TEM.2, R-TEM.13, R-ING.2, R-ING.3, R-EU.1, R-EU.3, "
                "R-EU.4, R-EU.6, R-CAN.1")
def ingestar_carga(ctx, actor, params, cuerpo, consulta):
    """Ingesta el archivo de una carga en su encuesta. **El** flujo de
    ingesta (D81): el de la sección Panelistas y el de Encuestas son este.

    La revisión (`solo_revisar`) dice, además de lo de siempre:

    * `archivo_repetido` — la carga de esta encuesta que ya trajo un archivo
      idéntico (R-EU.3). Confirmar igual exige `confirmar_archivo_repetido`.
    * `no_convocados` — en una encuesta con audiencia, quiénes del archivo no
      estaban convocados (R-EU.4). `excluir_no_convocados` los saca.
    * `consentimiento_por_finalidad` — quiénes quedan sin cada finalidad y
      qué implica (R-EU.6).
    * `tematicas` — la propuesta: la primera carga del estudio la pide para
      todas sus preguntas; las siguientes, solo para las nuevas (R-EU.2).
    * `canales` — con `canales_aceptados` (`{canal: versión del texto}`),
      cuántas personas quedarían con cada canal y cuántas no, por motivo
      (R-CAN.1). Declararlos exige `gestionar_canales`.
    """
    from . import canales_carga, encuestas_borrado

    carga_id = _entero(params["carga_id"])
    carga = cargas.obtener(ctx.boveda, carga_id)
    encuesta = encuestas.obtener(ctx.boveda, carga["encuesta_id"])
    preguntas = cuerpo.get("preguntas") or []
    columna_id = (cuerpo.get("columna_id") or "").strip()
    if not columna_id:
        raise DatosInvalidos("Falta indicar qué variable identifica al individuo.")
    # R-ING.2 — antes de leer el archivo, de pedir temáticas a Claude o de
    # crear a nadie: con una ingesta en curso no hay qué revisar. Todas las
    # cargas de una encuesta escriben en el mismo cuestionario: una a la vez.
    encuestas_borrado.exigir_sin_ingesta(ctx.boveda, encuesta["id"])
    cronometro = diferida.Cronometro()

    with cronometro.parte("despivotar"):
        # Las filas llegan del `.sav` o ya despivotadas, igual que en R3.9.
        contenido = (_archivo_de(cuerpo)
                     if cuerpo.get("archivo_base64") or cuerpo.get("archivo") else None)
        filas = (sav.filas_de(contenido) if contenido is not None
                 else (cuerpo.get("filas") or []))
        huella = cargas.huella(contenido=contenido,
                               filas=None if contenido is not None else filas)

        demograficas = sav.normalizar_demograficas(
            cuerpo.get("demograficas"), {c for fila in filas for c in fila},
            campos_validos=sav.campos_demograficos(ctx.boveda), conn=ctx.boveda)
    opciones_por_variable = {
        p.get("codigo"): (p.get("opciones") or {}) for p in preguntas
    }
    origen = cuerpo.get("origen") or "carga"
    tipo_id = cuerpo.get("tipo_identificador")
    de_panel = encuesta["tipo"] == encuestas.DE_PANEL
    # R-CAN.1 — los canales aceptados, con su texto. Se validan antes de nada
    # (sin texto no se registra) y declararlos es de quien gestiona canales.
    canales_aceptados = canales_carga.normalizar(ctx.boveda, cuerpo.get("canales_aceptados"))
    if canales_aceptados:
        actor.exigir("gestionar_canales")
    repetido = cargas.archivo_repetido(ctx.boveda, encuesta["id"], huella,
                                       excepto=carga_id)

    # D93 · R-MIX — toda carga es mixta: cada fila se resuelve por capas
    # (columna identificadora, ID de respuesta, dedup, persona nueva), con la
    # misma función para la revisión y para la confirmación. «Crea personas»
    # ya no es un modo que se elige: es lo que dice el reconocimiento.
    columna_respuesta = (cuerpo.get("columna_respuesta") or "").strip() or None
    if columna_respuesta and columna_respuesta == columna_id:
        raise DatosInvalidos(
            "La columna del ID de respuesta tiene que ser otra que la "
            "identificadora.", {"campo": "columna_respuesta"})
    # D110 — lo que identifica no es una pregunta del estudio y no se embebe.
    # Una sola vez, antes de separar los dos caminos: la revisión y el plan
    # que se congela salen de esta misma lista.
    preguntas = mod_ingesta.sin_identificadoras(
        preguntas, demograficas, columna_id, columna_respuesta)
    with cronometro.parte("reconocer"):
        reconocido = reconocimiento.reconocer(
            ctx.boveda, encuesta, filas, columna_id, tipo_id, origen,
            columna_respuesta=columna_respuesta, demograficas=demograficas,
            opciones_por_variable=opciones_por_variable)
    crea = reconocimiento.requiere_consentimiento(reconocido)
    modo = "crear_individuos" if crea else "existen"
    # R-MIX.4 — la evidencia se pide (y se aplica) solo si hay a quién crear.
    evidencia = _evidencia_normalizada(cuerpo) if crea else None
    filas_previa = reconocimiento.filas_para_previa(filas, reconocido)
    nuevas_previa = [f for f in filas_previa if not f[reconocimiento.COLUMNA_PERSONA]]

    if _revision_pedida(cuerpo):
        resumen = resumen_ingesta.resumir(
            _plan_de(cuerpo, columna_id=columna_id, origen=origen,
                     preguntas=preguntas, demograficas=demograficas, modo=modo,
                     columna_respuesta=columna_respuesta),
            filas, panel=encuesta.get("panel_id") if de_panel else None,
            evidencia=evidencia,
            destino_tipo="encuesta" if de_panel else "carga",
            nombre_destino=encuesta.get("nombre"))
        # R-MIX.3 — los conteos: existentes, nuevas (reconocidas por el dedup
        # y a crear) e ids desconocidos, con sus advertencias. Una proporción
        # de nuevas inesperada se destaca: es la protección que daba el modo
        # «ya existen» contra una columna o un tipo mal elegidos.
        resumen["reconocimiento"] = reconocimiento.resumen(
            reconocido, esperaba_existentes=(
                tipo_id == mod_ingesta.POR_ID_PERSONA
                or encuestas.tiene_audiencia(ctx.boveda, encuesta["id"])))
        resumen["encuesta"] = {"id": encuesta["id"], "nombre": encuesta["nombre"],
                               "tipo": encuesta["tipo"]}
        # R-CTL.4 — si la columna trae id_persona y se eligió otro tipo, la
        # revisión lo dice: buscar un UUID como id de la plataforma no
        # encuentra a nadie, y el aviso de no convocados mentiría.
        sugerido = mod_ingesta.tipo_sugerido([f.get(columna_id) for f in filas])
        resumen["identidad"]["tipo_sugerido"] = sugerido
        if sugerido and sugerido != (tipo_id or mod_ingesta.POR_ALIAS):
            resumen["identidad"]["aviso_tipo"] = (
                f"Los valores de «{columna_id}» tienen forma de id_persona, pero se "
                f"eligió identificarlos como "
                f"{mod_ingesta.ETIQUETAS_DE_IDENTIFICADOR.get(tipo_id or 'alias')}. "
                f"Conviene «Trae el id_persona del sistema».")
        resumen["archivo_repetido"] = repetido
        resumen["no_convocados"] = reconocimiento.no_convocados(
            ctx.boveda, encuesta["id"], reconocido)
        resumen["consentimiento_por_finalidad"] = cargas.consentimiento_por_finalidad(
            ctx.boveda, encuesta["id"], filas_previa, reconocimiento.COLUMNA_PERSONA,
            mod_ingesta.POR_ID_PERSONA, origen, evidencia=evidencia,
            crea_personas=crea)
        # R-TEM.2 — la propuesta de temáticas aparece en la revisión, junto
        # al resto de la configuración. Sale de **lo que el resumen dice que
        # va al store semántico**: las demográficas, las de identidad y las
        # excluidas ya quedaron afuera ahí, y no se vuelve a decidir en otro
        # lado. Si Claude falla o tarda, la revisión llega igual, con el
        # aviso: la carga no se frena por esto. `proponer_tematicas: false`
        # la omite (la pantalla ya tiene una lista editada para estas
        # mismas preguntas y no tiene por qué pagar ni esperar otra).
        disponibles = tematicas.preguntas_para_proponer(
            resumen["al_store_semantico"]["variables"], demograficas, columna_id)
        if cuerpo.get("proponer_tematicas", True) is not False:
            resumen["tematicas"] = _propuesta_de_tematicas(ctx, carga, disponibles)
        elif cuerpo.get("propuesta_previa") is not None \
                or cuerpo.get("tematicas_editadas") is not None:
            # R-TEM.13 — se marcó (o desmarcó) una variable como demográfica:
            # la propuesta que ya estaba se ajusta a las preguntas que siguen
            # yendo al store semántico, **sin volver a llamar a Claude**.
            propuesta, retiradas = tematicas.ajustar_a_preguntas(
                cuerpo.get("propuesta_previa") or [], disponibles)
            editadas, retiradas_editadas = tematicas.ajustar_a_preguntas(
                cuerpo.get("tematicas_editadas") or [], disponibles)
            resumen["tematicas"] = {
                "estado": "ajustada", "aviso": None,
                "propuesta": propuesta, "editadas": editadas,
                "retiradas": [t.get("nombre") for t in retiradas + retiradas_editadas],
            }
        else:
            resumen["tematicas"] = None
        # R-MIX.4 — los canales, como el consentimiento, se declaran para las
        # personas que se crean (las demás se registran desde la carga, R-CAN.2).
        resumen["canales"] = canales_carga.previa_de_archivo(
            ctx.boveda, encuesta["id"], nuevas_previa, reconocimiento.COLUMNA_PERSONA,
            mod_ingesta.POR_ID_PERSONA, origen, canales_aceptados,
            demograficas=demograficas, crea_personas=True) if crea else None
        return 200, resumen

    # R-EU.3 — el mismo archivo dos veces: se avisó en la revisión, y
    # confirmar igual es una decisión explícita.
    if repetido and not cuerpo.get("confirmar_archivo_repetido"):
        raise Conflicto(
            f"Este archivo es idéntico al de la carga «{repetido['nombre']}» de "
            f"esta encuesta. Si de verdad querés procesarlo otra vez, confirmalo.",
            {"motivo": "archivo_repetido", "carga": repetido})
    db.ejecutar(ctx.boveda, "update carga set archivo_huella = %s where id = %s",
                (huella, carga_id))
    duplicados = calidad.detectar_duplicados_en_filas(filas, columna_id)
    # Igual que en R3.9: la evidencia se valida **antes** de ingestar nada
    # (`aplicar` levanta sin escribir). Al revés dejaría el store semántico
    # con respuestas de gente que no existe en la bóveda. R-EU.4 — el
    # analista puede dejar afuera a los no convocados: las nuevas no se crean.
    with cronometro.parte("crear_individuos"):
        aplicado = reconocimiento.aplicar(
            ctx.boveda, encuesta, carga_id, filas, reconocido, origen=origen,
            evidencia_consentimiento=(cuerpo.get("evidencia_consentimiento")
                                      if crea else None),
            demograficas=demograficas, opciones_por_variable=opciones_por_variable,
            actor=actor, excluir_no_convocados=bool(cuerpo.get("excluir_no_convocados")))
    creacion = aplicado["creacion"]
    # Las personas tienen que estar commiteadas antes de que arranque la
    # primera tarea, y la huella también.
    ctx.boveda.commit()
    if not aplicado["filas"]:
        raise DatosInvalidos(
            "Ninguna fila del archivo quedó vinculada a una persona: no hay nada "
            "que ingestar. Revisá la columna identificadora y su tipo.",
            {"reconocimiento": reconocimiento.resumen(reconocido)})

    with cronometro.parte("armar_plan"):
        # El plan identifica por el `id_persona` ya resuelto: los lotes no
        # vuelven a reconocer a nadie (el plan se congela al confirmar). Lo
        # que se eligió en la pantalla queda en `identificacion`.
        plan = _con_constancia_de_dedup(
            _plan_de(cuerpo, columna_id=reconocimiento.COLUMNA_PERSONA,
                     tipo_identificador=mod_ingesta.POR_ID_PERSONA, origen=origen,
                     preguntas=preguntas, demograficas=demograficas, modo=modo),
            filas)
        plan["identificacion"] = {"columna_id": columna_id,
                                  "tipo_identificador": tipo_id or mod_ingesta.POR_ALIAS,
                                  "columna_respuesta": columna_respuesta}
        plan["reconocimiento"] = reconocido["conteos"]
        if canales_aceptados and creacion:
            # R-CAN.1 / R-MIX.4 — congelados con el plan, para las personas
            # que esta carga creó: cada lote registra los canales de las suyas,
            # y la auditoría dice quién los declaró.
            plan["canales_aceptados"] = canales_aceptados
            plan["canales_declarados_por"] = actor.email or actor.uid
            plan["canales_para"] = [c["id_persona"] for c in creacion.get("creados") or []]
    salida = diferida.encolar(
        ctx.boveda, "carga", carga_id, plan,
        aplicado["filas"], actor=actor, encolador=ctx.encolador, cronometro=cronometro,
        # D92 · R-CAN-C.1 — la carga (y su encuesta automática) dejan de ser
        # provisorias en la transacción que crea el trabajo.
        confirmar_carga=carga_id)
    # R-CAN-C.5 — cerrar la ventana no detiene nada: se dice.
    salida["aviso_cerrar"] = diferida.AVISO_CERRAR_NO_DETIENE
    salida["sin_clave_de_dedup"] = plan["sin_clave_de_dedup"]
    salida["encuesta_id"] = encuesta["id"]
    salida["reconocimiento"] = reconocimiento.resumen(reconocido)
    salida["excluidas_no_convocadas"] = aplicado["excluidas_no_convocadas"]

    salida["duplicados_en_el_archivo"] = duplicados
    if creacion is not None:
        salida["creacion_de_individuos"] = creacion
    return 202, salida


# ════════════════════════════════════════════════════════════════════
#  Fase 8 — Calidad del dato semántico
# ════════════════════════════════════════════════════════════════════
#
# Todo lo de acá **propone**: ninguna ruta aplica una corrección. El texto es
# lo que se embebe, y una reescritura automática equivocada degrada la
# búsqueda en silencio. Las decisiones viajan después, en las preguntas de la
# ingesta o del reproceso, y solo si el analista las eligió.

def _distribucion_del_cuerpo(cuerpo, codigos):
    """La distribución de valores que mandó la pantalla, en cualquiera de
    sus tres formas: las filas del archivo (`.csv`/`.xlsx`, que viven en el
    navegador), `{codigo: {valor: filas}}`, o las muestras `{codigo:
    [{valor, filas}]}` que devuelve el análisis de un `.sav`."""
    if cuerpo.get("filas") is not None:
        return calidad_dato.distribucion_de_filas(cuerpo.get("filas"), codigos)
    if isinstance(cuerpo.get("distribucion"), dict):
        return {str(c): {str(v): int(n) for v, n in (pv or {}).items()}
                for c, pv in cuerpo["distribucion"].items()}
    muestras = cuerpo.get("muestras") or {}
    if not isinstance(muestras, dict):
        raise DatosInvalidos("`muestras` es un objeto «código → [{valor, filas}]».")
    return {
        str(codigo): {str(m.get("valor")): int(m.get("filas") or 0)
                      for m in (lista or []) if m.get("valor") not in (None, "")}
        for codigo, lista in muestras.items()
    }


def _preguntas_del_cuerpo(cuerpo):
    preguntas = [p for p in (cuerpo.get("preguntas") or [])
                 if isinstance(p, dict) and p.get("codigo")]
    if not preguntas:
        raise DatosInvalidos("Hace falta la lista de preguntas a analizar.")
    return preguntas


@ruta("POST", "/calidad/diagnostico", "ingestar",
      requisito="R8.1, R8.2, R8.3, R8.4, R8.5, R8.6, R8.7")
def diagnosticar_calidad(ctx, actor, params, cuerpo, consulta):
    """El diagnóstico de calidad de un archivo que no es `.sav`.

    Con un `.sav` llega en la respuesta de `/sav/analizar`; un `.csv` o un
    `.xlsx` se leen en el navegador, así que la pantalla manda las filas acá.
    No escribe nada.
    """
    preguntas = _preguntas_del_cuerpo(cuerpo)
    distribucion = _distribucion_del_cuerpo(
        cuerpo, {p["codigo"] for p in preguntas})
    filas = cuerpo.get("filas")
    return 200, calidad_dato.diagnosticar(
        preguntas, distribucion,
        filas_total=len(filas) if isinstance(filas, list) else None,
        valores_no_respuesta=cuerpo.get("valores_no_respuesta"))


@ruta("POST", "/calidad/vista-previa", "ingestar", requisito="R8.8")
def vista_previa_calidad(ctx, actor, params, cuerpo, consulta):
    """Cómo va a quedar el texto embebido de cada variable, con valores
    reales del archivo.

    Lo calcula el servidor con `ingesta.respuesta_de` —lo mismo que corre al
    ingestar— y no la pantalla con una copia en JavaScript: dos
    implementaciones de «qué se embebe» divergirían, y lo que divergiría es
    justamente la vista que dice «esto es lo que se va a escribir». La
    pantalla la pide cada vez que se corrige algo.
    """
    preguntas = _preguntas_del_cuerpo(cuerpo)
    distribucion = _distribucion_del_cuerpo(
        cuerpo, {p["codigo"] for p in preguntas})
    return 200, {"items": calidad_dato.vistas_previas(preguntas, distribucion)}


@ruta("GET", "/encuestas/<encuesta_id>/preguntas", "leer", requisito="R8.9")
def preguntas_de_encuesta(ctx, actor, params, cuerpo, consulta):
    """Las preguntas de un estudio ya ingestado, como están, con lo que hace
    falta para corregirlas y reprocesar."""
    return 200, reproceso.estado(ctx.boveda, ctx.semantica, "encuesta",
                                 _entero(params["encuesta_id"]))


@ruta("GET", "/cargas/<carga_id>/preguntas", "leer", requisito="R8.9")
def preguntas_de_carga(ctx, actor, params, cuerpo, consulta):
    return 200, reproceso.estado(ctx.boveda, ctx.semantica, "carga",
                                 _entero(params["carga_id"]))


def _reprocesar(ctx, actor, destino_tipo, destino_id, cuerpo):
    """Misma ruta para revisar y para ejecutar, con `solo_revisar`: como en
    la importación (R7.2), lo que la revisión dice que va a pasar sale del
    mismo plan que después se encola."""
    return reproceso.lanzar(
        ctx.boveda, ctx.semantica, destino_tipo, destino_id,
        cuerpo.get("preguntas") or [], actor=actor, encolador=ctx.encolador,
        solo_revisar=_revision_pedida(cuerpo),
        forzar=bool(cuerpo.get("forzar")))


@ruta("POST", "/encuestas/<encuesta_id>/reproceso", "ingestar", requisito="R8.9")
def reprocesar_encuesta(ctx, actor, params, cuerpo, consulta):
    """Corrige textos, mapeos o normalización de un estudio ya ingestado y
    re-embebe solo lo que cambió, por la vía diferida. Sin volver a subir el
    archivo."""
    return _reprocesar(ctx, actor, "encuesta", _entero(params["encuesta_id"]),
                       cuerpo)


@ruta("POST", "/cargas/<carga_id>/reproceso", "ingestar", requisito="R8.9")
def reprocesar_carga(ctx, actor, params, cuerpo, consulta):
    return _reprocesar(ctx, actor, "carga", _entero(params["carga_id"]), cuerpo)


# Tope del archivo subido. El `.sav` viaja en base64 adentro del JSON, así
# que ocupa un tercio más que en disco, y todo el cuerpo tiene que entrar en
# el límite de request del hosting. 22 MiB de `.sav` dan ~30 MiB de cuerpo,
# que es lo último que pasa con margen. Por encima de eso la subida falla en
# la red, sin llegar acá: mejor decirlo con un mensaje que se entienda.
LIMITE_SAV_BYTES = 22 * 1024 * 1024


def _archivo_de(cuerpo):
    """El `.sav` llega en base64 dentro del JSON. Es un archivo binario y la
    API es JSON: subirlo aparte pediría multipart en la Cloud Function, que
    complica más de lo que ahorra para los tamaños de un export de campo."""
    import base64

    crudo = cuerpo.get("archivo_base64") or cuerpo.get("archivo")
    if not crudo:
        raise DatosInvalidos("Falta el archivo .sav (campo «archivo_base64»).")
    try:
        contenido = base64.b64decode(crudo, validate=True)
    except Exception:
        raise DatosInvalidos("El archivo no viene en base64 válido.")
    if len(contenido) > LIMITE_SAV_BYTES:
        raise DatosInvalidos(
            f"El archivo pesa {len(contenido) / 1048576:.1f} MB y el máximo "
            f"que admite la subida es {LIMITE_SAV_BYTES // 1048576} MB. "
            f"Partilo por olas o quitale del export las variables que no se "
            f"van a ingestar.",
            {"bytes": len(contenido), "limite_bytes": LIMITE_SAV_BYTES},
        )
    return contenido


@ruta("POST", "/panelistas/regularizar", "enrolar", requisito="R3.9")
def regularizar_consentimiento(ctx, actor, params, cuerpo, consulta):
    """Saca de `pendiente_consentimiento` a quien ya tiene base legal.

    Es la contraparte del alta por SAV: esas personas se crean sin
    consentimiento registrado y no se las puede convocar hasta pasar por acá.
    """
    ids = cuerpo.get("ids_persona") or []
    if not ids:
        raise DatosInvalidos("Hace falta al menos un id_persona.")
    return 200, sav.regularizar(
        ctx.boveda, ids,
        (cuerpo.get("finalidad") or "contacto_participacion"),
        cuerpo.get("version_texto"), actor,
    )


@ruta("POST", "/consultas/csv-identificado", "exportar_identificado",
      requisito="R3.10")
def exportar_identificado(ctx, actor, params, cuerpo, consulta):
    """CSV con datos de contacto, a partir de un resultado ya reidentificado.

    Exige la reidentificación hecha: exportar no puede ser un segundo camino
    para sacar PII, porque entonces habría uno auditado y otro no. Y se
    registra con motivo propio, distinto de haberla visto en pantalla.
    """
    reidentificacion = cuerpo.get("reidentificacion")
    if not reidentificacion or not reidentificacion.get("items"):
        raise DatosInvalidos(
            "La exportación con datos necesita un resultado ya reidentificado. "
            "Pedí primero POST /reidentificacion y mandá su respuesta acá.",
            {"ruta_previa": "POST /reidentificacion"},
        )
    ids = [i["id_persona"] for i in reidentificacion["items"]]
    auditoria.registrar_reidentificacion(
        ctx.boveda, ids, actor=actor, motivo="exportacion",
        contexto={"ruta": "POST /consultas/csv-identificado",
                  "personas": len(ids)},
    )
    ctx.boveda.commit()
    return 200, {
        "csv": consultas.a_csv_identificado(reidentificacion, cuerpo.get("resultado")),
        "nombre_archivo": consultas.nombre_archivo_identificado(),
        "personas": len(ids),
        "contiene_datos_personales": True,
    }


@ruta("POST", "/paneles/desde-consulta", "gestionar_paneles", requisito="R3.11")
def panel_desde_consulta(ctx, actor, params, cuerpo, consulta):
    # R-LN.2 — los de la lista negra quedan afuera por defecto. Incluirlos
    # es una decisión de quien gestiona la lista.
    incluir = _bandera(cuerpo.get("incluir_lista_negra"))
    if incluir:
        actor.exigir("gestionar_lista_negra")
    return 201, paneles.desde_consulta(
        ctx.boveda, cuerpo.get("nombre"), cuerpo.get("resultado") or {},
        definicion=cuerpo.get("definicion"),
        descripcion=cuerpo.get("descripcion"),
        actor=actor, consulta_id=cuerpo.get("consulta_id"),
        incluir_lista_negra=incluir,
    )


# ════════════════════════════════════════════════════════════════════
#  R3.14 — Catálogo de atributos demográficos
# ════════════════════════════════════════════════════════════════════
#
# Leer el catálogo lo puede hacer cualquiera que pueda leer: la pantalla de
# carga, la de consultas y la de composición lo necesitan para armar sus
# desplegables. **Escribirlo es solo de admin** (`gestionar_atributos`):
# define con qué se puede segmentar al panel entero y, cuando marca una
# categoría especial, toca una obligación legal.

@ruta("GET", "/atributos", "leer", requisito="R3.14")
def listar_atributos(ctx, actor, params, cuerpo, consulta):
    return 200, {
        "items": atributos.listar(
            ctx.boveda,
            solo_activos=_bandera(consulta.get("activos")),
            incluir_especiales=not _bandera(consulta.get("sin_especiales")),
        )
    }


@ruta("GET", "/atributos/<atributo_id>", "leer", requisito="R3.14")
def ver_atributo(ctx, actor, params, cuerpo, consulta):
    return 200, atributos.obtener(ctx.boveda, params["atributo_id"])


@ruta("POST", "/atributos", "gestionar_atributos", requisito="R3.14")
def crear_atributo(ctx, actor, params, cuerpo, consulta):
    salida = atributos.crear(ctx.boveda, cuerpo or {}, actor=actor)
    ctx.boveda.commit()
    return 201, salida


@ruta("PATCH", "/atributos/<atributo_id>", "gestionar_atributos", requisito="R3.14")
def editar_atributo(ctx, actor, params, cuerpo, consulta):
    cuerpo = cuerpo or {}
    # `activo` se maneja por su propio camino: desactivar no es editar, y
    # tiene una regla propia (los del núcleo no se desactivan).
    if "activo" in cuerpo and len(cuerpo) == 1:
        salida = atributos.desactivar(
            ctx.boveda, params["atributo_id"], bool(cuerpo["activo"]), actor=actor)
    else:
        salida = atributos.editar(
            ctx.boveda, params["atributo_id"], cuerpo, actor=actor)
    ctx.boveda.commit()
    return 200, salida


@ruta("DELETE", "/atributos/<atributo_id>", "gestionar_atributos", requisito="R3.14")
def eliminar_atributo(ctx, actor, params, cuerpo, consulta):
    salida = atributos.eliminar(ctx.boveda, params["atributo_id"], actor=actor)
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/atributos/<atributo_id>/categorias", "gestionar_atributos",
      requisito="R3.14")
def agregar_categoria(ctx, actor, params, cuerpo, consulta):
    salida = atributos.agregar_categoria(
        ctx.boveda, params["atributo_id"], cuerpo or {}, actor=actor)
    ctx.boveda.commit()
    return 201, salida


@ruta("PATCH", "/atributos/<atributo_id>/categorias/<categoria_id>",
      "gestionar_atributos", requisito="R3.14")
def editar_categoria(ctx, actor, params, cuerpo, consulta):
    salida = atributos.editar_categoria(
        ctx.boveda, params["atributo_id"], _entero(params["categoria_id"]),
        cuerpo or {}, actor=actor)
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/atributos/<atributo_id>/recalcular", "gestionar_atributos",
      requisito="R3.14")
def recalcular_atributo(ctx, actor, params, cuerpo, consulta):
    """R3.14.h — corregido el vocabulario, se recalculan los canónicos desde
    los valores crudos guardados. Sin volver a pedir el archivo original."""
    salida = atributos.recalcular(
        ctx.boveda, params["atributo_id"], actor=actor,
        # R-MAP.5 — corregir el mapeo y recalcular desde los crudos, sin
        # volver a subir el archivo.
        mapeo=(cuerpo or {}).get("mapeo"))
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/atributos/<atributo_id>/sugerir-mapeo", "ingestar",
      requisito="R-MAP.2")
def sugerir_mapeo_de_atributo(ctx, actor, params, cuerpo, consulta):
    """R-MAP.2 — qué categoría parece corresponderle a cada valor del archivo.

    Es una propuesta y nada más: la pantalla la precarga en el desplegable y
    quien carga confirma o corrige. No escribe nada.
    """
    cuerpo = cuerpo or {}
    return 200, sav.sugerir_mapeo(
        ctx.boveda, params["atributo_id"],
        cuerpo.get("valores") or [],
        etiquetas=cuerpo.get("etiquetas") or {})


@ruta("GET", "/atributos-auditoria", "cumplimiento", requisito="R3.14")
def auditoria_atributos(ctx, actor, params, cuerpo, consulta):
    """Quién tocó el vocabulario y cuándo. Va con `cumplimiento` porque el
    uso previsto es una revisión: que no aparezca una categoría especial sin
    que nadie la haya decidido."""
    return 200, {"items": atributos.auditoria(
        ctx.boveda, atributo_id=_entero(consulta.get("atributo_id")))}


@ruta("GET", "/panelistas/<id_persona>/atributos", "leer", requisito="R3.14")
def atributos_de_persona(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": atributos.valores_de(
        ctx.boveda, params["id_persona"],
        momento=_momento(ctx, consulta))}


@ruta("GET", "/panelistas/<id_persona>/atributos/historial", "leer",
      requisito="R4.1.a")
def historial_de_atributos(ctx, actor, params, cuerpo, consulta):
    """Todos los valores que tuvo la persona, con su vigencia."""
    return 200, {"items": atributos.historial_de(
        ctx.boveda, params["id_persona"], consulta.get("clave"))}


@ruta("PUT", "/panelistas/<id_persona>/atributos/<clave>", "enrolar",
      requisito="R3.14")
def fijar_atributo_de_persona(ctx, actor, params, cuerpo, consulta):
    salida = atributos.fijar(
        ctx.boveda, params["id_persona"], params["clave"],
        (cuerpo or {}).get("valor"), origen="edicion",
        fecha_referencia=(cuerpo or {}).get("fecha_referencia"),
        # R4.1.a — para cargar un cambio que ya ocurrió. Sin esto, el
        # historial diría que la persona cambió el día que alguien lo editó.
        vigencia_desde=(cuerpo or {}).get("vigencia_desde"))
    ctx.boveda.commit()
    return 200, salida


# ════════════════════════════════════════════════════════════════════
#  Fase 4 · 4A — Contacto
# ════════════════════════════════════════════════════════════════════

@ruta("POST", "/panelistas/<id_persona>/acceso-portal", "enrolar",
      requisito="R6.1.a")
def emitir_acceso_al_portal(ctx, actor, params, cuerpo, consulta):
    """Le manda al panelista el enlace para crear su contraseña.

    Va con `enrolar` y no con `gestionar_usuarios`: no es dar de alta a nadie
    en la aplicación de administración —el panelista no es un usuario del
    sistema y no tiene rol—, es un trámite sobre la ficha de una persona que
    ya está en el panel, igual que corregirle el celular.

    `POST` y no `GET` por lo mismo que la ruta equivalente de R2.12: tiene
    efecto —emite una credencial de un solo uso y escribe el rastro—, y un
    `GET` con efectos lo dispara solo cualquier prefetch.
    """
    salida = portal.emitir_para_panelista(
        ctx.boveda, params["id_persona"], actor=actor)
    ctx.boveda.commit()
    return 200, salida


@ruta("GET", "/panelistas/<id_persona>/acceso-portal", "leer",
      requisito="R6.1.a")
def historial_de_acceso_al_portal(ctx, actor, params, cuerpo, consulta):
    """Qué enlaces se le emitieron, quién los pidió y cuáles siguen vivos."""
    return 200, {"items": portal.emisiones_de(ctx.boveda, params["id_persona"])}


@ruta("GET", "/panelistas/<id_persona>/canales", "leer", requisito="R4.4")
def canales_de_persona(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": preferencias.listar(ctx.boveda, params["id_persona"])}


@ruta("PUT", "/panelistas/<id_persona>/canales/<canal>", "gestionar_canales",
      requisito="R4.4")
def fijar_canal(ctx, actor, params, cuerpo, consulta):
    """Registra que esta persona acepta ese canal, con el texto con que lo
    aceptó. Sin ese texto, «aceptó recibir WhatsApp» es una afirmación sin
    respaldo."""
    salida = preferencias.otorgar(
        ctx.boveda, params["id_persona"], params["canal"],
        version_texto=(cuerpo or {}).get("version_texto"),
        origen=(cuerpo or {}).get("origen") or "edicion")
    ctx.boveda.commit()
    return 200, salida


@ruta("DELETE", "/panelistas/<id_persona>/canales/<canal>", "gestionar_canales",
      requisito="R4.4")
def revocar_canal(ctx, actor, params, cuerpo, consulta):
    """Deja de ser elegible para ese canal, sin afectar los otros.

    Es la mitigación mínima del riesgo de cumplimiento que anota la spec: sin
    canal de entrada, un «STOP» o un bloqueo en WhatsApp no llega al sistema,
    así que la revocación tiene que poder hacerse a mano."""
    salida = preferencias.revocar(ctx.boveda, params["id_persona"], params["canal"])
    ctx.boveda.commit()
    return 200, salida


# D87 — la sección «WhatsApp Flow» de la encuesta (R4.5) se unificó en los
# mensajes: `PUT/GET /encuestas/<id>/flow`, `GET/POST /encuestas/<id>/whatsapp`
# y `GET /whatsapp/plantillas` ya no existen. Un mensaje con plantilla de Flow
# se arma y se envía por las rutas de mensajes (`/mensajes/plantillas`,
# `/encuestas/<id>/mensajes…`), con los mismos públicos y el mismo registro.


@ruta("GET", "/diagnostico/contacto", "leer", requisito="R4.3, R4.5")
def diagnostico_contacto(ctx, actor, params, cuerpo, consulta):
    """Qué tan endurecida está la landing y si el canal de WhatsApp está listo.

    Las tres cosas que informa —proveedor de códigos, desafío y credenciales
    de Meta— son condiciones para poder anunciar la landing y para poder
    enviar, y su ausencia no puede ser una sorpresa.

    Pide `leer` y no `cumplimiento`: quien reparte el enlace del formulario
    público es operaciones, y es justo quien necesita saber si la
    verificación funciona de verdad antes de repartirlo. Lo que devuelve son
    nombres de proveedor y booleanos —**ningún valor de credencial**—, así que
    no hay nada que proteger más allá de la sesión."""
    return 200, {
        "verificacion": verificacion_contacto.diagnostico(conn=ctx.boveda),
        "desafio": desafio.diagnostico(),
        "whatsapp": whatsapp.diagnostico(),
    }


@ruta("POST", "/diagnostico/contacto/correo-prueba", "cumplimiento",
      requisito="R-MAIL.4")
def correo_de_prueba(ctx, actor, params, cuerpo, consulta):
    """Manda un correo de prueba a la dirección indicada, sin crear un
    panelista. Es la forma de comprobar la configuración entera —credencial,
    remitente, salida de red desde Cloud Run, SPF/DKIM— antes de anunciar el
    portal: un SMTP bloqueado por egress falla de forma poco clara, y es
    mejor verlo acá que en el primer panelista sin acceso.

    Pide `cumplimiento` y no `leer`: manda un correo a cualquier dirección
    desde la cuenta de Equipos. A diferencia del portal, el motivo del fallo
    **sí** se devuelve: quien prueba es quien tiene que arreglarlo.

    No pasa por el modo desarrollo: sin proveedor real, la prueba falla."""
    destino = ((cuerpo or {}).get("destino") or "").strip()
    canal, destino = verificacion_contacto.normalizar_destino(
        verificacion_contacto.EMAIL, destino)
    if verificacion_contacto._nombre_proveedor(os.environ) != "workspace":
        raise EnvioNoConfigurado(
            "La prueba manda un correo de verdad, y el proveedor de envío no es "
            "`workspace`: configurá VERIFICACION_ENVIO_PROVEEDOR=workspace.",
            {"proveedor": verificacion_contacto._nombre_proveedor(os.environ)})
    servidor = correo.Workspace.desde_entorno()
    asunto, texto = correo.armar(correo.PRUEBA, None)
    try:
        envio = servidor.enviar(destino, asunto, texto)
    except correo.ErrorEnvio as error:
        correo.registrar(ctx.boveda, correo.PRUEBA, destino, servidor.nombre,
                         "fallido", motivo=error.motivo, intentos=error.intentos)
        ctx.boveda.commit()
        return 200, {"enviado": False, "destino": destino, "motivo": error.motivo,
                     "transitorio": error.transitorio, "intentos": error.intentos}
    correo.registrar(ctx.boveda, correo.PRUEBA, destino, servidor.nombre,
                     "enviado", intentos=envio["intentos"], duracion_ms=envio["ms"])
    ctx.boveda.commit()
    return 200, {"enviado": True, "destino": destino, "remitente": servidor.remitente,
                 **envio}


@ruta("GET", "/diagnostico/contacto/envios", "cumplimiento", requisito="R-MAIL.4")
def envios_de_correo(ctx, actor, params, cuerpo, consulta):
    """Los envíos recientes —por defecto los fallidos—, con destinatario,
    momento y motivo, y cuántos salieron por día contra el tope de
    Workspace. Pide `cumplimiento`: lista direcciones de correo."""
    estado = (consulta.get("estado") or "fallido").strip().lower()
    if estado not in ("fallido", "enviado", "todos"):
        raise DatosInvalidos("`estado` es fallido, enviado o todos.")
    return 200, {
        "items": correo.listar(ctx.boveda, None if estado == "todos" else estado,
                               limite=_entero(consulta.get("limite") or 100)),
        "por_dia": correo.por_dia(ctx.boveda),
        "tope_diario": correo.TOPE_DIARIO,
    }


# ════════════════════════════════════════════════════════════════════
#  Fase 4 · 4B — Inteligencia
# ════════════════════════════════════════════════════════════════════

# ── R4.1.b · Series comparables ──────────────────────────────────────

@ruta("GET", "/series", "leer", requisito="R4.1.b")
def listar_series(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": series.listar(
        ctx.semantica, incluir_inactivas=_bandera(consulta.get("inactivas")))}


@ruta("POST", "/series", "gestionar_series", requisito="R4.1.b")
def crear_serie(ctx, actor, params, cuerpo, consulta):
    salida = series.crear(ctx.semantica, ctx.boveda, cuerpo or {}, actor=actor)
    ctx.semantica.commit()
    ctx.boveda.commit()
    return 201, salida


@ruta("GET", "/series/<clave>", "leer", requisito="R4.1.b")
def ver_serie(ctx, actor, params, cuerpo, consulta):
    return 200, series.obtener(ctx.semantica, params["clave"])


@ruta("PATCH", "/series/<clave>", "gestionar_series", requisito="R4.1.b")
def editar_serie(ctx, actor, params, cuerpo, consulta):
    salida = series.editar(ctx.semantica, ctx.boveda, params["clave"],
                           cuerpo or {}, actor=actor)
    ctx.semantica.commit()
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/series/<clave>/categorias", "gestionar_series",
      requisito="R4.1.b")
def agregar_categoria_de_serie(ctx, actor, params, cuerpo, consulta):
    salida = series.agregar_categoria(ctx.semantica, ctx.boveda, params["clave"],
                                      cuerpo or {}, actor=actor)
    ctx.semantica.commit()
    ctx.boveda.commit()
    return 201, salida


@ruta("POST", "/series/<clave>/preguntas", "gestionar_series",
      requisito="R4.1.b")
def agregar_pregunta_a_serie(ctx, actor, params, cuerpo, consulta):
    """Declara que esta pregunta es la misma medición que las otras.

    El sistema puede haberla sugerido, pero agregarla es siempre un acto de
    una persona: por eso esto es un POST y no un efecto de pedir sugerencias.
    """
    cuerpo = cuerpo or {}
    if not cuerpo.get("pregunta_id"):
        raise DatosInvalidos("Falta `pregunta_id`.")
    salida = series.agregar_pregunta(
        ctx.semantica, ctx.boveda, params["clave"],
        _entero(cuerpo["pregunta_id"]), mapeo=cuerpo.get("mapeo"),
        origen=cuerpo.get("origen") or "declarada", actor=actor)
    ctx.semantica.commit()
    ctx.boveda.commit()
    return 201, salida


@ruta("DELETE", "/series/<clave>/preguntas/<pregunta_id>", "gestionar_series",
      requisito="R4.1.b")
def quitar_pregunta_de_serie(ctx, actor, params, cuerpo, consulta):
    salida = series.quitar_pregunta(
        ctx.semantica, ctx.boveda, params["clave"],
        _entero(params["pregunta_id"]), actor=actor)
    ctx.semantica.commit()
    ctx.boveda.commit()
    return 200, salida


@ruta("PUT", "/series/<clave>/preguntas/<pregunta_id>/mapeo",
      "gestionar_series", requisito="R4.1.b")
def mapear_opciones(ctx, actor, params, cuerpo, consulta):
    salida = series.mapear(
        ctx.semantica, ctx.boveda, params["clave"],
        _entero(params["pregunta_id"]), (cuerpo or {}).get("mapeo") or {},
        actor=actor)
    ctx.semantica.commit()
    ctx.boveda.commit()
    return 200, salida


@ruta("GET", "/series/<clave>/sugerencias", "gestionar_series",
      requisito="R4.1.b")
def sugerencias_de_serie(ctx, actor, params, cuerpo, consulta):
    """Preguntas candidatas de otras olas. **Propone; no agrega ninguna.**"""
    salida = series.sugerir(
        ctx.semantica, params["clave"],
        pregunta_id=consulta.get("pregunta_id"),
        proveedor=ctx.embeddings)
    # El embedding del texto de cada pregunta se cachea la primera vez: vale
    # la pena persistirlo aunque la ruta sea de lectura.
    ctx.semantica.commit()
    return 200, salida


@ruta("GET", "/preguntas", "leer", requisito="R4.1.b")
def preguntas_del_corpus(ctx, actor, params, cuerpo, consulta):
    """Las preguntas de todas las olas, para armar una serie.

    La primera pregunta de una serie no se puede sugerir —sin una de
    referencia no hay contra qué comparar—, así que tiene que poder elegirse
    de una lista."""
    return 200, {"items": series.preguntas_disponibles(
        ctx.semantica, clave_o_id=consulta.get("serie"),
        cuestionario_id=_entero(consulta["cuestionario"])
                        if consulta.get("cuestionario") else None)}


@ruta("GET", "/series/<clave>/auditoria", "leer", requisito="R4.1.b")
def auditoria_de_serie(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": series.auditoria(ctx.boveda, params["clave"])}


# ── R4.1.c · Vista longitudinal ──────────────────────────────────────

@ruta("GET", "/panelistas/<id_persona>/longitudinal", "reidentificar",
      requisito="R4.1.c")
def linea_de_tiempo(ctx, actor, params, cuerpo, consulta):
    """En qué olas participó y qué contestó en cada una.

    Pide `reidentificar` y no `leer`: ver la línea de tiempo de una persona
    identificada es justo la operación que deshace la seudonimización. Queda
    registrada (R3.10), y el módulo lo hace por su cuenta para que ninguna
    ruta se pueda olvidar."""
    salida = longitudinal.de_persona(
        ctx.boveda, ctx.semantica, params["id_persona"], actor=actor)
    ctx.boveda.commit()
    return 200, salida


@ruta("GET", "/series/<clave>/transiciones", "leer", requisito="R4.1.c")
def transiciones_de_serie(ctx, actor, params, cuerpo, consulta):
    """Cuántas personas pasaron de cada categoría a cada otra entre dos olas.

    No reidentifica: son conteos sobre `id_persona`."""
    return 200, longitudinal.transiciones(
        ctx.semantica, params["clave"],
        desde=consulta.get("desde"), hasta=consulta.get("hasta"))


# ── R4.2 · Optimizador de muestreo ───────────────────────────────────

@ruta("GET", "/encuestas/<encuesta_id>/optimizar", "muestrear",
      requisito="R4.2")
def optimizar_muestra(ctx, actor, params, cuerpo, consulta):
    """La selección que mejor cierra la brecha respetando lo duro.

    **Propone.** Convocar sigue siendo una acción explícita, igual que con las
    reglas de R3.1."""
    encuestas.exigir_de_panel(ctx.boveda, _entero(params["encuesta_id"]))
    return 200, optimizador.optimizar(
        ctx.boveda, _entero(params["encuesta_id"]),
        dimension=consulta.get("dimension", "sexo"),
        cantidad=consulta.get("cantidad", 100),
        estado=consulta.get("estado", "activo"),
        canal=consulta.get("canal"))


@ruta("GET", "/encuestas/<encuesta_id>/optimizar/comparar", "muestrear",
      requisito="R4.2")
def comparar_metodos(ctx, actor, params, cuerpo, consulta):
    """La misma pregunta por los dos métodos, para poder justificar el cambio."""
    encuestas.exigir_de_panel(ctx.boveda, _entero(params["encuesta_id"]))
    return 200, optimizador.comparar(
        ctx.boveda, _entero(params["encuesta_id"]),
        dimension=consulta.get("dimension", "sexo"),
        cantidad=consulta.get("cantidad", 100),
        estado=consulta.get("estado", "activo"),
        canal=consulta.get("canal"))


@ruta("GET", "/paneles/<panel_id>/pesos-optimizador", "leer", requisito="R4.2")
def ver_pesos(ctx, actor, params, cuerpo, consulta):
    return 200, optimizador.obtener_pesos(ctx.boveda, _entero(params["panel_id"]))


@ruta("PUT", "/paneles/<panel_id>/pesos-optimizador", "configurar_optimizador",
      requisito="R4.2")
def guardar_pesos(ctx, actor, params, cuerpo, consulta):
    salida = optimizador.guardar_pesos(
        ctx.boveda, _entero(params["panel_id"]), cuerpo or {}, actor=actor)
    ctx.boveda.commit()
    return 200, salida


@ruta("GET", "/yo", None)
def quien_soy(ctx, actor, params, cuerpo, consulta):
    return 200, actor.como_dict()


# ════════════════════════════════════════════════════════════════════
#  Fase 6 · El portal del panelista
# ════════════════════════════════════════════════════════════════════
# Ninguna de estas rutas recibe un `id_persona`. Sale de `portal.persona_de`,
# que lo resuelve desde el `uid` del token contra `cuenta_panelista`. Es la
# única forma de que «solo puede ver y modificar su propia persona» no
# dependa de que cada ruta se acuerde de comprobarlo.

def _yo(ctx, actor):
    return portal.persona_de(ctx.boveda, actor.uid)


@ruta("POST", "/portal/clave/enlace", None, requisito="R6.1.a, R6.1.c")
def portal_pedir_enlace(ctx, actor, params, cuerpo, consulta):
    """«Crear mi contraseña» y «me la olvidé» son la misma ruta.

    El cliente dice cuál de los dos textos mostró, y eso va al registro como
    motivo; lo que hace el servidor es idéntico, y la respuesta también.
    Separarlas en dos rutas con dos respuestas sería darle a quien prueba
    direcciones una segunda forma de preguntar lo mismo.
    """
    cuerpo = cuerpo or {}
    motivo = (cuerpo.get("motivo") or portal.RECUPERACION)
    if motivo not in portal.MOTIVOS_DE_ENLACE:
        motivo = portal.RECUPERACION
    salida = portal.pedir_enlace_de_clave(
        ctx.boveda, cuerpo.get("email"), motivo=motivo,
        origen=ctx.origen or cuerpo.get("origen"))
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/portal/clave", None, requisito="R6.1.a")
def portal_fijar_clave(ctx, actor, params, cuerpo, consulta):
    """Fija la contraseña con el token del enlace, y deja la sesión abierta."""
    cuerpo = cuerpo or {}
    salida = portal.fijar_clave(ctx.boveda, cuerpo.get("token"),
                                cuerpo.get("clave"), ctx.credenciales)
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/portal/sesion/clave", None, requisito="R6.1.b")
def portal_entrar(ctx, actor, params, cuerpo, consulta):
    """Correo y contraseña. Todo lo que falla contesta lo mismo.

    El commit va **también cuando falla**: el intento fallido se registra en
    la misma transacción, y si se perdiera con el rollback el límite de tasa
    no contaría nada. Es el detalle que convierte la regla en control.
    """
    cuerpo = cuerpo or {}
    try:
        salida = portal.iniciar_sesion(
            ctx.boveda, cuerpo.get("email"), cuerpo.get("clave"),
            ctx.credenciales, origen=ctx.origen or cuerpo.get("origen"))
    except ErrorApi:
        ctx.boveda.commit()
        raise
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/portal/clave/cambio", None, requisito="R6.1.c")
def portal_cambiar_clave(ctx, actor, params, cuerpo, consulta):
    """Con sesión abierta y la contraseña actual. Cierra las demás sesiones."""
    cuerpo = cuerpo or {}
    try:
        salida = portal.cambiar_clave(
            ctx.boveda, _yo(ctx, actor), cuerpo.get("actual"),
            cuerpo.get("nueva"), ctx.credenciales, origen=ctx.origen or cuerpo.get("origen"))
    except ErrorApi:
        ctx.boveda.commit()
        raise
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/portal/sesion", None, requisito="R6.2")
def portal_sesion(ctx, actor, params, cuerpo, consulta):
    """Confirma el vínculo de la sesión ya abierta con su persona."""
    salida = portal.vincular(ctx.boveda, actor.uid, actor.email)
    ctx.boveda.commit()
    return 200, {**salida, "id_persona": str(salida["id_persona"])}


@ruta("GET", "/portal/perfil", None, requisito="R6.5")
def portal_perfil(ctx, actor, params, cuerpo, consulta):
    return 200, portal.perfil(ctx.boveda, _yo(ctx, actor))


@ruta("PATCH", "/portal/perfil", None, requisito="R6.5")
def portal_editar_perfil(ctx, actor, params, cuerpo, consulta):
    salida = portal.editar_atributos(
        ctx.boveda, _yo(ctx, actor), (cuerpo or {}).get("atributos") or {})
    ctx.boveda.commit()
    return 200, salida


@ruta("POST", "/portal/contacto/verificacion", None, requisito="R6.6")
def portal_pedir_verificacion(ctx, actor, params, cuerpo, consulta):
    cuerpo = cuerpo or {}
    return 200, portal.pedir_verificacion_de_contacto(
        ctx.boveda, _yo(ctx, actor), cuerpo.get("canal"), cuerpo.get("destino"),
        origen=ctx.origen or cuerpo.get("origen"))


@ruta("POST", "/portal/contacto", None, requisito="R6.6, R6.1.d, R6.1.f")
def portal_confirmar_contacto(ctx, actor, params, cuerpo, consulta):
    cuerpo = cuerpo or {}
    try:
        salida = portal.confirmar_contacto(
            ctx.boveda, _yo(ctx, actor), cuerpo.get("canal"),
            cuerpo.get("destino"), cuerpo.get("codigo"),
            clave=cuerpo.get("clave"), credenciales=ctx.credenciales,
            origen=ctx.origen or cuerpo.get("origen"))
    except ErrorApi:
        ctx.boveda.commit()
        raise
    ctx.boveda.commit()
    return 200, salida


@ruta("GET", "/portal/puntos", None, requisito="R6.3")
def portal_puntos(ctx, actor, params, cuerpo, consulta):
    return 200, portal.resumen_de_puntos(ctx.boveda, _yo(ctx, actor))


@ruta("GET", "/portal/premios", None, requisito="R6.4")
def portal_premios(ctx, actor, params, cuerpo, consulta):
    return 200, portal.catalogo(ctx.boveda, _yo(ctx, actor))


@ruta("GET", "/portal/canjes", None, requisito="R6.4")
def portal_canjes(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": portal.mis_canjes(ctx.boveda, _yo(ctx, actor))}


@ruta("POST", "/portal/canjes", None, requisito="R6.4")
def portal_canjear(ctx, actor, params, cuerpo, consulta):
    salida = portal.solicitar_canje(
        ctx.boveda, _yo(ctx, actor), _entero((cuerpo or {}).get("premio_id")))
    ctx.boveda.commit()
    return 201, salida


@ruta("GET", "/portal/canales", None, requisito="R6.7")
def portal_canales(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": portal.canales(ctx.boveda, _yo(ctx, actor))}


@ruta("PUT", "/portal/canales/<canal>", None, requisito="R6.7")
def portal_cambiar_canal(ctx, actor, params, cuerpo, consulta):
    salida = portal.cambiar_canal(
        ctx.boveda, _yo(ctx, actor), params["canal"],
        bool((cuerpo or {}).get("activo")))
    ctx.boveda.commit()
    return 200, salida


@ruta("GET", "/portal/finalidades", None, requisito="R6.8")
def portal_finalidades(ctx, actor, params, cuerpo, consulta):
    return 200, {"items": portal.finalidades(ctx.boveda, _yo(ctx, actor))}


@ruta("POST", "/portal/finalidades/<finalidad>/retiro", None,
      requisito="R6.8, R6.1.d")
def portal_retirar_finalidad(ctx, actor, params, cuerpo, consulta):
    """Retirar una finalidad **no** es darse de baja: el panel queda intacto.

    `POST .../retiro` y no `DELETE` desde que R6.1.d le agregó la
    contraseña: un `DELETE` con cuerpo es legal pero hay intermediarios que
    lo descartan, y un cuerpo descartado acá dejaría a la gente sin poder
    retirar nada.
    """
    cuerpo = cuerpo or {}
    try:
        salida = portal.retirar_finalidad(
            ctx.boveda, _yo(ctx, actor), params["finalidad"],
            conn_semantica=ctx.semantica, clave=cuerpo.get("clave"),
            credenciales=ctx.credenciales, origen=ctx.origen or cuerpo.get("origen"))
    except ErrorApi:
        ctx.boveda.commit()
        raise
    ctx.boveda.commit()
    return 200, salida


@ruta("GET", "/portal/baja", None, requisito="R6.9")
def portal_previo_a_la_baja(ctx, actor, params, cuerpo, consulta):
    """Lo que hay que leer antes de confirmar, con el saldo a la vista."""
    return 200, portal.previo_a_la_baja(ctx.boveda, _yo(ctx, actor))


@ruta("POST", "/portal/baja", None, requisito="R6.9, R6.1.d")
def portal_darse_de_baja(ctx, actor, params, cuerpo, consulta):
    cuerpo = cuerpo or {}
    try:
        salida = portal.darse_de_baja(
            ctx.boveda, _yo(ctx, actor), conn_semantica=ctx.semantica,
            clave=cuerpo.get("clave"), credenciales=ctx.credenciales,
            origen=ctx.origen or cuerpo.get("origen"))
    except ErrorApi:
        ctx.boveda.commit()
        raise
    ctx.boveda.commit()
    return 200, salida
