"""R-CF.4 a R-CF.8 — Los mensajes de una encuesta: invitar, recordar y
agradecer desde el sistema (`specs/SPEC_convocatoria_y_mensajes.md`, D85).

Hasta acá el sistema **registraba** el campo; esto lo **opera**. Cada encuesta
tiene sus mensajes —un nombre libre y un canal—, y cada mensaje se envía a uno
de cuatro públicos. Lo que no hay que deshacer:

**Nunca el mismo mensaje dos veces a la misma persona por error.** «No enviado
aún» se calcula sobre el registro (`envio`): quien tiene un envío aceptado,
entregado o leído de ese mensaje no lo vuelve a recibir; un fallido cuenta como
no enviado, así que el reintento lo incluye. Un envío en curso no se lanza dos
veces para el mismo mensaje: lo impide el índice de la `0029` (un trabajo
activo por destino, y el destino es el mensaje). Y dentro de un envío, cada
persona se registra y se commitea apenas sale: si Cloud Tasks reintenta un
lote, quien ya tiene su fila en este trabajo no se vuelve a mandar.

**Quién lo recibe lo decide la regla de siempre** (`preferencias.filtrar_
contactables`): lista negra primero, consentimiento de contacto, preferencia
por el canal y un celular (o un correo) válido. Se reaplica en cada lote, no
solo en la vista previa: alguien que entra a la lista negra a mitad del envío
no recibe nada. Es la misma regla de los dos ejes de R4.4, y es lo que hace
que R-CF.8 «respete el canal que aceptó cada panelista» sin una regla nueva.

**El primer mensaje convoca, los siguientes no.** El primer envío aceptado a
una persona en una encuesta marca su participación como convocada, con esa
fecha. Los siguientes no son convocatorias nuevas: no inflan la fatiga. Un
agradecimiento a quien ya respondió tampoco la convoca —ya respondió—.

**«No contestaron» son las respuestas ingestadas**, no las de Alchemer en
tiempo real (non-goal de la spec). Recordar sobre la última carga alcanza.

**El Flow es un botón, no una sección (D87).** Una plantilla de WhatsApp lleva
un botón de URL (la encuesta en Alchemer, con el `id_persona` al final) o uno
de Flow (el `id_persona` va como `flow_token`, como en R4.5). Es un atributo
de la plantilla: los dos tipos tienen los mismos cuatro públicos, la misma
regla de elegibilidad y el mismo registro en `envio`. Para uno de Flow, «Flow
publicado y plantilla aprobada» se exige al guardar y al enviar.
"""

import csv
import io
import json
import os
from datetime import datetime, timezone

from . import db, diferida, encuestas, preferencias, whatsapp
from .errores import Conflicto, DatosInvalidos, NoEncontrado

OPERACION = "envio_mensaje"
DESTINO = "mensaje"
MENSAJES_POR_LOTE = 50

WHATSAPP = "whatsapp"
CORREO = "correo"
CANALES = (WHATSAPP, CORREO)
# El canal del mensaje → la preferencia de canal que tiene que tener la
# persona (R4.4).
PREFERENCIA_DE = {WHATSAPP: preferencias.WHATSAPP, CORREO: preferencias.EMAIL}

# D87 — el tipo de botón de la plantilla de un mensaje de WhatsApp.
BOTON_URL = "url"
BOTON_FLOW = "flow"
BOTONES = {BOTON_URL: "Botón de URL", BOTON_FLOW: "Botón de Flow"}

# Qué puede ir en cada `{{n}}` del texto de una plantilla. Un conjunto fijo:
# lo que no está acá no se manda.
NOMBRE_PANELISTA = "nombre_panelista"
NOMBRE_ENCUESTA = "nombre_encuesta"
# R-CTL.3 — un valor escrito al crear el mensaje, igual para todos («hasta el
# viernes 14», «ganás 200 puntos»). Va como `{"fuente": "texto_fijo",
# "valor": …}`. El nombre del **cliente** no es una fuente a propósito: es
# confidencial y el respondente no tiene por qué saber para quién es el
# estudio (R-CLI.4).
TEXTO_FIJO = "texto_fijo"
FUENTES_DE_PARAMETRO = {
    NOMBRE_PANELISTA: "Nombre del panelista",
    NOMBRE_ENCUESTA: "Nombre de la encuesta",
    TEXTO_FIJO: "Texto fijo (igual para todos)",
}
# Lo que Meta admite en un parámetro de texto: sin saltos de línea ni
# tabulaciones, y sin más de cuatro espacios seguidos.
LARGO_MAXIMO_TEXTO_FIJO = 200

# R-CTL.2 — los encabezados que el sistema no sabe completar.
ENCABEZADOS_CON_ARCHIVO = {"IMAGE": "imagen", "VIDEO": "video",
                           "DOCUMENT": "documento", "LOCATION": "ubicación"}
# Meta rechaza un parámetro vacío: sin nombre, se saluda igual.
NOMBRE_POR_DEFECTO = "panelista"

TODOS = "todos"
NO_ENVIADO = "no_enviado"
NO_CONTESTARON = "no_contestaron"
RESPONDIERON = "respondieron"
PUBLICOS = {
    TODOS: "Todos",
    NO_ENVIADO: "No enviado aún",
    NO_CONTESTARON: "No contestaron",
    RESPONDIERON: "Respondieron",
}

ACEPTADO = "aceptado"
FALLIDO = "fallido"
ENTREGADO = "entregado"
LEIDO = "leido"
# Lo que cuenta como «ya lo recibió». Un fallido no. Hoy solo se escriben
# `aceptado` y `fallido`: entregado y leído llegarían por el webhook de Meta
# (R-CF.7), diferido. La base ya los admite y cada envío guarda su
# `id_mensaje_meta`, así que sumarlos no exige migrar ni pierde lo enviado.
RECIBIDOS = (ACEPTADO, ENTREGADO, LEIDO)

# R-SEG.3 (D105) — el envío a una persona de la convocatoria. No es uno de
# los cuatro públicos que se eligen para un envío masivo: se lanza desde la
# fila de la persona.
INDIVIDUAL = "individual"
PUBLICO_INDIVIDUAL_ETIQUETA = "Una persona"

# R-SEG.1 (D102) — qué le pasó a una persona con un mensaje, según su
# **último** envío de ese mensaje. «No enviado» es no tener ninguno; un
# fallido es «con error» aunque antes haya recibido otro, porque es lo último
# que se sabe de ese número.
NO_ENVIADO_AUN = "no_enviado"
ENVIADO = "enviado"
ESTADOS_DE_SEGUIMIENTO = {
    NO_ENVIADO_AUN: "No enviado",
    ENVIADO: "Enviado",
    ENTREGADO: "Entregado",
    LEIDO: "Leído",
    FALLIDO: "Con error",
}
# Del estado de `envio` al de seguimiento: «aceptado» es «enviado» (Meta lo
# tomó y todavía no confirmó la entrega).
SEGUIMIENTO_DE_ESTADO = {ACEPTADO: ENVIADO, ENTREGADO: ENTREGADO, LEIDO: LEIDO,
                         FALLIDO: FALLIDO}
ESTADO_DE_SEGUIMIENTO = {v: k for k, v in SEGUIMIENTO_DE_ESTADO.items()}


def seguimiento_de(estado_envio):
    """El estado de seguimiento de un estado de `envio` (None → no enviado)."""
    return SEGUIMIENTO_DE_ESTADO.get(estado_envio, NO_ENVIADO_AUN)


def normalizar_estados(crudos):
    """`"enviado,fallido"` o `["enviado", "fallido"]` → la lista validada."""
    if crudos in (None, "", []):
        return []
    lista = crudos if isinstance(crudos, (list, tuple)) else str(crudos).split(",")
    estados = [str(e).strip().lower() for e in lista if str(e).strip()]
    desconocidos = [e for e in estados if e not in ESTADOS_DE_SEGUIMIENTO]
    if desconocidos:
        raise DatosInvalidos(f"Estado de mensaje desconocido: {desconocidos[0]!r}.",
                             {"estados": list(ESTADOS_DE_SEGUIMIENTO)})
    return list(dict.fromkeys(estados))


# R-SEG.2 (D104) — los códigos de error de Meta, en palabras. Agrupar los
# fallidos por motivo es lo que dice qué hacer con ellos: a un número sin
# WhatsApp hay que llamarlo; a quien topó el límite de marketing, esperar.
SIN_WHATSAPP = "131026"
MOTIVOS_DE_META = {
    SIN_WHATSAPP: "El número no tiene WhatsApp (o no puede recibir este mensaje)",
    "131049": "Límite de mensajes de marketing para ese usuario",
    "131050": "El usuario dejó de recibir mensajes de marketing",
    "131048": "Límite por spam: Meta frenó los envíos de este número",
    "131056": "Demasiados mensajes seguidos al mismo número",
    "130429": "Límite de envíos de la cuenta alcanzado",
    "131047": "Pasaron más de 24 horas desde el último mensaje del usuario",
    "131021": "El destinatario es el mismo número que envía",
    "131030": "El número no está en la lista permitida (cuenta de prueba)",
    "131042": "Problema de pago en la cuenta de WhatsApp Business",
    "131031": "La cuenta de WhatsApp Business está bloqueada",
    "131000": "Error de Meta sin detalle",
    "131008": "Falta un parámetro de la plantilla",
    "131009": "Un parámetro de la plantilla no es válido",
    "132000": "La cantidad de parámetros no coincide con la plantilla",
    "132001": "La plantilla no existe en ese idioma",
    "132005": "El texto de la plantilla con los parámetros es demasiado largo",
    "132007": "El texto viola la política de formato de la plantilla",
    "132012": "Un parámetro no tiene el formato que pide la plantilla",
    "132015": "La plantilla está pausada",
    "132016": "La plantilla está deshabilitada",
    "133010": "El número de envío no está registrado",
    "100": "Número inválido o parámetro inválido",
}
MOTIVO_SIN_CODIGO = "otro"


def codigo_de_meta(error):
    """El código de Meta de un error al enviar, si lo trae (`Conflicto` de
    `whatsapp._pedir`, con `detalle.meta.code`)."""
    detalle = getattr(error, "detalle", None) or {}
    meta = detalle.get("meta") if isinstance(detalle, dict) else None
    codigo = (meta or {}).get("code") if isinstance(meta, dict) else None
    return str(codigo) if codigo not in (None, "") else None


def motivo_de(codigo, error=None):
    """`(clave, etiqueta)` del motivo de un fallido. Sin código, el texto tal
    como llegó, agrupado como «otro»."""
    if codigo and str(codigo) in MOTIVOS_DE_META:
        return str(codigo), MOTIVOS_DE_META[str(codigo)]
    if codigo:
        return str(codigo), f"Error {codigo} de Meta" + (f": {error}" if error else "")
    return MOTIVO_SIN_CODIGO, error or "Sin detalle"

MOTIVOS_DE_EXCLUSION = {
    "lista_negra": "En lista negra",
    "sin_consentimiento": "Sin consentimiento de contacto",
    "sin_preferencia_whatsapp": "No aceptó WhatsApp como canal",
    "sin_preferencia_email": "No aceptó el correo como canal",
    "sin_celular": "Sin celular",
    "celular_invalido": "Celular inválido",
    "sin_email": "Sin correo",
    "no_existe": "Ya no existe (se dio de baja)",
    # P1 (D104) — Meta ya informó que ese número no tiene WhatsApp: no se
    # vuelve a pagar un mensaje que va a fallar.
    "sin_whatsapp": "Meta informó que su número no tiene WhatsApp",
}

LIMITE_DIARIO_CORREO = 2000


# ════════════════════════════════════════════════════════════════════
#  R-CF.4 · Los mensajes
# ════════════════════════════════════════════════════════════════════

def _serializar(fila, conteos=None):
    conteos = conteos or {}
    return {
        "id": fila["id"],
        "encuesta_id": fila["encuesta_id"],
        "nombre": fila["nombre"],
        "canal": fila["canal"],
        "plantilla": fila["plantilla"],
        "plantilla_idioma": fila["plantilla_idioma"],
        "parametros": fila["parametros"] or [],
        "url_boton": fila["url_boton"],
        # D87 — `url`, `flow` o None (sin botón, o un correo).
        "boton": fila.get("boton"),
        "flow_id": fila.get("flow_id"),
        "asunto": fila["asunto"],
        "cuerpo": fila["cuerpo"],
        "creado_en": fila["creado_en"].isoformat(),
        "recibieron": conteos.get("recibieron", 0),
        "fallidos": conteos.get("fallidos", 0),
        # R-SEG.1 / P1 — personas por el estado de su último envío.
        "por_estado": conteos.get("por_estado") or {},
        "ultimo_envio": conteos.get("ultimo_envio"),
    }


def _conteos(conn, ids_mensaje):
    if not ids_mensaje:
        return {}
    return {f["encuesta_mensaje_id"]: {
                "recibieron": f["recibieron"], "fallidos": f["fallidos"],
                "ultimo_envio": f["ultimo"].isoformat() if f["ultimo"] else None}
            for f in db.todas(
                conn,
                """select encuesta_mensaje_id,
                          count(distinct id_persona) filter (
                              where estado = any(%s))::int        as recibieron,
                          count(*) filter (where estado = 'fallido')::int as fallidos,
                          max(enviado_en)                          as ultimo
                     from envio where encuesta_mensaje_id = any(%s)
                    group by 1""",
                (list(RECIBIDOS), list(ids_mensaje)))}


def listar(conn, encuesta_id):
    encuestas.obtener(conn, encuesta_id)
    filas = db.todas(conn, "select * from encuesta_mensaje where encuesta_id = %s "
                           "order by creado_en, id", (encuesta_id,))
    ids = [f["id"] for f in filas]
    conteos = _conteos(conn, ids)
    por_estado = conteos_por_estado(conn, ids)
    return [_serializar(f, {**(conteos.get(f["id"]) or {}),
                            "por_estado": por_estado.get(f["id"], {})}) for f in filas]


def obtener(conn, encuesta_id, mensaje_id):
    fila = db.una(conn, "select * from encuesta_mensaje where id = %s and encuesta_id = %s",
                  (mensaje_id, encuesta_id))
    if not fila:
        raise NoEncontrado(f"No existe el mensaje {mensaje_id} de esa encuesta.")
    return _serializar(fila, _conteos(conn, [fila["id"]]).get(fila["id"]))


def boton_de(plantilla):
    """D87 — qué botón lleva una plantilla: `flow` si tiene uno de Flow, `url`
    si tiene uno de URL, None si es de solo texto."""
    if plantilla.get("flow_id"):
        return BOTON_FLOW
    if plantilla.get("boton_url"):
        return BOTON_URL
    return None


def plantillas_para_mensajes(entorno=None, pedir=None):
    """R-CF.4 / D87 — las plantillas aprobadas que sirven para un mensaje: las
    de botón de URL (la invitación y el recordatorio), las de botón de Flow
    (la encuesta adentro de WhatsApp) y las de solo texto (un
    agradecimiento). Cada una dice cuál es (`boton`, `boton_etiqueta`)."""
    salida = whatsapp.listar_plantillas(entorno=entorno, pedir=pedir,
                                        solo_con_flow=False)
    for plantilla in salida.get("plantillas") or []:
        plantilla["boton"] = boton_de(plantilla)
        plantilla["boton_etiqueta"] = BOTONES.get(plantilla["boton"], "Solo texto")
        # R-CTL.2 — se lista igual, con el motivo: que no aparezca sería
        # dejar a alguien buscando una plantilla aprobada que no ve.
        plantilla["no_soportada"] = encabezado_no_soportado(plantilla)
    salida["fuentes_de_parametro"] = FUENTES_DE_PARAMETRO
    salida["botones"] = BOTONES
    # La lista de `listar_plantillas` avisa cuando no hay de Flow: para los
    # mensajes no es un problema, hay de URL.
    salida["avisos"] = [a for a in salida.get("avisos") or []
                        if "botón de Flow" not in a]
    return salida


def encabezado_no_soportado(plantilla):
    """R-CTL.2 — por qué el encabezado de la plantilla no se puede completar
    desde el sistema, o None. Un encabezado de texto fijo está bien; uno con
    variable o con archivo haría fallar **cada** envío en Meta, porque el
    sistema no manda ese dato."""
    encabezado = plantilla.get("encabezado") or {}
    formato = (encabezado.get("formato") or "").upper()
    que = (ENCABEZADOS_CON_ARCHIVO.get(formato)
           or ("texto variable" if encabezado.get("variable") else None))
    if not que:
        return None
    return (f"La plantilla «{plantilla.get('nombre')}» tiene un encabezado con {que}, "
            f"que todavía no se puede completar desde el sistema: cada envío "
            f"fallaría en Meta. Usá una plantilla sin encabezado o con un "
            f"encabezado de texto fijo.")


def url_distinta(tipo_boton, boton, url_alchemer):
    """R-CF.4 / R-CTL.1 — por qué el botón de la plantilla no lleva a la URL de
    Alchemer de la encuesta, o None. La comparación es **exacta**: una
    diferencia de `http`/`https` o de una barra final ya es otra dirección."""
    if tipo_boton != BOTON_URL or not boton:
        return None
    if not boton["dinamico"]:
        return ("El botón de la plantilla tiene una URL fija: no puede llevar el "
                "id_persona, y las respuestas volverían sin saber de quién son.")
    if not url_alchemer:
        return ("La encuesta todavía no tiene su URL de Alchemer: no se puede "
                "comprobar que el botón lleve a esta encuesta.")
    if boton["base"] != url_alchemer:
        return ("El botón de la plantilla no lleva a la URL de Alchemer de la "
                "encuesta: la gente iría a otro lado.")
    return None


def _normalizar_parametros(crudos):
    """Cada parámetro del cuerpo: una fuente (`nombre_panelista`,
    `nombre_encuesta`) o un texto fijo (`{"fuente": "texto_fijo", "valor":
    …}`). Lo que no está en `FUENTES_DE_PARAMETRO` no se manda."""
    salida = []
    for n, crudo in enumerate(crudos or [], 1):
        fuente = crudo.get("fuente") if isinstance(crudo, dict) else crudo
        if fuente not in FUENTES_DE_PARAMETRO:
            raise DatosInvalidos(f"Parámetro desconocido: {fuente!r}.",
                                 {"fuentes": list(FUENTES_DE_PARAMETRO)})
        if fuente != TEXTO_FIJO:
            salida.append(fuente)
            continue
        valor = str((crudo.get("valor") if isinstance(crudo, dict) else "") or "").strip()
        if not valor:
            raise DatosInvalidos(f"El parámetro {{{{{n}}}}} es un texto fijo y está vacío: "
                                 f"escribí qué va ahí.", {"campo": "parametros", "indice": n})
        if any(c in valor for c in "\n\t\r") or "     " in valor:
            raise DatosInvalidos(
                f"El texto fijo del parámetro {{{{{n}}}}} no puede tener saltos de línea, "
                f"tabulaciones ni más de cuatro espacios seguidos: Meta lo rechaza.",
                {"campo": "parametros", "indice": n})
        if len(valor) > LARGO_MAXIMO_TEXTO_FIJO:
            raise DatosInvalidos(
                f"El texto fijo del parámetro {{{{{n}}}}} pasa de "
                f"{LARGO_MAXIMO_TEXTO_FIJO} caracteres.", {"campo": "parametros", "indice": n})
        salida.append({"fuente": TEXTO_FIJO, "valor": valor})
    return salida


def _exigir_flow_publicado(plantilla, entorno=None, pedir=None):
    """D87 — un mensaje de Flow exige el Flow publicado, al guardar y al
    enviar (la validación de la sección vieja, R4.5)."""
    publicado, motivo = whatsapp.estado_del_flow(plantilla.get("flow_id"),
                                                 entorno=entorno, pedir=pedir)
    if not publicado:
        raise DatosInvalidos(motivo, {"motivo": "flow_no_publicado",
                                      "flow_id": plantilla.get("flow_id")})


def _plantilla_aprobada(nombre, idioma, entorno=None, pedir=None):
    """La plantilla `(nombre, idioma)` si existe y está aprobada. Si no, el
    motivo, como `DatosInvalidos`: una plantilla no aprobada o pausada no se
    puede asociar ni enviar (R-CF.4)."""
    if not whatsapp.configurado(entorno) or not whatsapp.config(entorno)["waba_id"]:
        raise DatosInvalidos(
            "No hay credenciales de WhatsApp configuradas: no se pueden leer ni "
            "enviar plantillas.", {"motivo": "whatsapp_sin_configurar"})
    encontradas = whatsapp.candidatas(nombre, idioma, entorno=entorno, pedir=pedir)
    if len(encontradas) > 1:
        raise DatosInvalidos(
            f"Hay {len(encontradas)} plantillas «{nombre}», una por idioma: hay "
            f"que elegir el idioma.",
            {"idiomas": sorted(p["idioma"] for p in encontradas if p["idioma"])})
    if not encontradas:
        raise DatosInvalidos(f"No existe la plantilla «{nombre}» en la cuenta de Meta.",
                             {"motivo": "plantilla_inexistente"})
    plantilla = encontradas[0]
    if plantilla["estado"] != whatsapp.PLANTILLA_APROBADA:
        raise DatosInvalidos(
            f"La plantilla «{nombre}» está en «{plantilla['estado']}»: Meta tiene "
            f"que aprobarla antes de usarla.",
            {"motivo": "plantilla_no_aprobada", "estado": plantilla["estado"]})
    return plantilla


def guardar(conn, encuesta_id, datos, actor=None, mensaje_id=None,
            entorno=None, pedir=None):
    """Crea (o edita) un mensaje de la encuesta.

    WhatsApp: la plantilla tiene que estar aprobada, y cada `{{n}}` de su
    texto tiene que tener de dónde sale (`parametros`). Si su botón de URL
    no coincide con la URL de Alchemer de la encuesta, **se avisa antes de
    guardar** (`409 url_distinta`): es la forma más fácil de mandar a la gente
    a la encuesta equivocada. Guardar igual exige `confirmar_url_distinta`.

    Correo: asunto y cuerpo. `{nombre}`, `{encuesta}` y `{enlace}` se
    reemplazan al enviar; si el cuerpo no trae `{enlace}`, se agrega al final.
    """
    datos = datos or {}
    encuesta = encuestas.obtener(conn, encuesta_id)
    nombre = (datos.get("nombre") or "").strip()
    if not nombre:
        raise DatosInvalidos("El mensaje necesita un nombre: «Invitación», "
                             "«Recordatorio 2»…", {"campo": "nombre"})
    canal = (datos.get("canal") or WHATSAPP).strip().lower()
    if canal not in CANALES:
        raise DatosInvalidos(f"Canal desconocido: {canal!r}.", {"canales": list(CANALES)})

    valores = {"nombre": nombre, "canal": canal, "plantilla": None,
               "plantilla_idioma": None, "parametros": [], "url_boton": None,
               "boton": None, "flow_id": None, "asunto": None, "cuerpo": None}
    avisos = []
    if canal == WHATSAPP:
        plantilla = _plantilla_aprobada((datos.get("plantilla") or "").strip(),
                                        (datos.get("plantilla_idioma") or "").strip() or None,
                                        entorno=entorno, pedir=pedir)
        # R-CTL.2 — un encabezado que el sistema no sabe completar no se guarda.
        motivo_encabezado = encabezado_no_soportado(plantilla)
        if motivo_encabezado:
            raise DatosInvalidos(motivo_encabezado, {
                "motivo": "encabezado_no_soportado",
                "encabezado": plantilla.get("encabezado")})
        parametros = _normalizar_parametros(datos.get("parametros"))
        if len(parametros) != plantilla["parametros_cuerpo"]:
            raise DatosInvalidos(
                f"La plantilla tiene {plantilla['parametros_cuerpo']} parámetro(s) "
                f"en el texto y se indicaron {len(parametros)}: cada uno tiene que "
                f"tener de dónde sale.", {"campo": "parametros"})
        tipo_boton = boton_de(plantilla)
        boton = plantilla.get("boton_url") if tipo_boton == BOTON_URL else None
        valores.update(plantilla=plantilla["nombre"], plantilla_idioma=plantilla["idioma"],
                       parametros=parametros, boton=tipo_boton,
                       url_boton=boton["base"] if boton else None,
                       flow_id=plantilla.get("flow_id") if tipo_boton == BOTON_FLOW else None)
        if tipo_boton == BOTON_FLOW:
            # D87 — Flow publicado y plantilla aprobada: lo que validaba la
            # sección vieja, ahora al guardar el mensaje.
            _exigir_flow_publicado(plantilla, entorno=entorno, pedir=pedir)
        if boton:
            distinta = url_distinta(tipo_boton, boton, encuesta.get("url_alchemer"))
            if distinta:
                if not datos.get("confirmar_url_distinta"):
                    raise Conflicto(distinta, {
                        "motivo": "url_distinta", "url_boton": boton["base"],
                        "url_alchemer": encuesta.get("url_alchemer")})
                avisos.append(distinta)
    else:
        asunto = (datos.get("asunto") or "").strip()
        cuerpo = (datos.get("cuerpo") or "").strip()
        if not asunto or not cuerpo:
            raise DatosInvalidos("Un mensaje por correo necesita asunto y cuerpo.",
                                 {"campo": "asunto" if not asunto else "cuerpo"})
        valores.update(asunto=asunto, cuerpo=cuerpo)
        if not encuesta.get("url_alchemer"):
            avisos.append("La encuesta no tiene URL de Alchemer: el correo va a "
                          "salir sin enlace a la encuesta.")

    columnas = list(valores)
    try:
        if mensaje_id is None:
            fila = db.una(
                conn,
                f"""insert into encuesta_mensaje (encuesta_id, creado_por, {', '.join(columnas)})
                    values (%s, %s, {', '.join(['%s'] * len(columnas))})
                    returning id""",
                (encuesta_id, getattr(actor, "email", None) or getattr(actor, "uid", None),
                 *[json.dumps(v) if c == "parametros" else v for c, v in valores.items()]))
            mensaje_id = fila["id"]
        else:
            obtener(conn, encuesta_id, mensaje_id)
            db.ejecutar(
                conn,
                f"""update encuesta_mensaje
                       set {', '.join(c + ' = %s' for c in columnas)}, actualizado_en = now()
                     where id = %s""",
                (*[json.dumps(v) if c == "parametros" else v for c, v in valores.items()],
                 mensaje_id))
    except Exception as error:  # noqa: BLE001
        if "encuesta_mensaje_nombre_unico" in str(error):
            conn.rollback()
            raise Conflicto(f"La encuesta ya tiene un mensaje «{nombre}».",
                            {"campo": "nombre"}) from None
        raise
    salida = obtener(conn, encuesta_id, mensaje_id)
    salida["avisos"] = avisos
    return salida


def borrar(conn, encuesta_id, mensaje_id):
    """Un mensaje que ya se envió no se borra: su registro es lo que dice a
    quién se le escribió, y «no enviado aún» se calcula sobre él."""
    mensaje = obtener(conn, encuesta_id, mensaje_id)
    if db.una(conn, "select 1 as hay from envio where encuesta_mensaje_id = %s limit 1",
              (mensaje_id,)):
        raise Conflicto(f"El mensaje «{mensaje['nombre']}» ya se envió: no se borra, "
                        f"porque su registro es lo que dice a quién se le escribió.",
                        {"motivo": "mensaje_enviado"})
    db.ejecutar(conn, "delete from encuesta_mensaje where id = %s", (mensaje_id,))
    return {"borrado": mensaje_id}


# ════════════════════════════════════════════════════════════════════
#  R-CF.5 · Públicos, vista previa y envío
# ════════════════════════════════════════════════════════════════════

def publico(conn, encuesta_id, mensaje_id, cual, id_persona=None):
    """Los `id_persona` de un público. La audiencia es la participación de la
    encuesta: convocados y quienes respondieron.

    - `todos`: toda la audiencia.
    - `no_enviado`: quienes no tienen un envío aceptado, entregado o leído
      **de este mensaje** (un fallido no cuenta), sin importar los demás.
    - `no_contestaron` / `respondieron`: según las respuestas **ingestadas**.
    - `individual` (R-SEG.3): una persona de la convocatoria, `id_persona`.
    """
    if cual == INDIVIDUAL:
        if not id_persona:
            raise DatosInvalidos("Falta a quién enviarle el mensaje.",
                                 {"campo": "id_persona"})
        try:
            fila = db.una(conn, """select id_persona from participacion
                                    where encuesta_id = %s and id_persona = %s""",
                          (encuesta_id, str(id_persona)))
        except Exception:  # noqa: BLE001 — un id que no es uuid no está
            conn.rollback()
            fila = None
        if not fila:
            raise NoEncontrado("Esa persona no está en la convocatoria de la encuesta.",
                               {"id_persona": str(id_persona)})
        return [str(fila["id_persona"])]
    if cual not in PUBLICOS:
        raise DatosInvalidos(f"Público desconocido: {cual!r}.", {"publicos": list(PUBLICOS)})
    condicion = {
        TODOS: "true",
        NO_ENVIADO: """not exists (select 1 from envio e
                                    where e.encuesta_mensaje_id = %(mensaje)s
                                      and e.id_persona = pa.id_persona
                                      and e.estado = any(%(recibidos)s))""",
        NO_CONTESTARON: "not pa.respondio",
        RESPONDIERON: "pa.respondio",
    }[cual]
    return [str(f["id_persona"]) for f in db.todas(
        conn,
        f"""select pa.id_persona from participacion pa
             where pa.encuesta_id = %(encuesta)s and {condicion}
             order by pa.id_persona""",
        {"encuesta": encuesta_id, "mensaje": mensaje_id, "recibidos": list(RECIBIDOS)})]


def _contactables(conn, ids, canal):
    """La regla de siempre (R4.4, R-LN.2), más el correo presente para el
    canal correo: `filtrar_contactables` no lo exige. Y, por WhatsApp, quien
    tiene su número marcado sin WhatsApp (P1, D104) queda afuera con ese
    motivo: es un mensaje que se paga y va a fallar."""
    contactables, excluidos = preferencias.filtrar_contactables(
        conn, ids, PREFERENCIA_DE[canal])
    if canal == WHATSAPP and contactables:
        sin = numeros_sin_whatsapp(conn, contactables)
        if sin:
            excluidos.setdefault("sin_whatsapp", []).extend(sorted(sin))
            contactables = [i for i in contactables if i not in sin]
    if canal == CORREO and contactables:
        con_correo = {str(f["id_persona"]) for f in db.todas(
            conn, """select id_persona from persona
                      where id_persona = any(%s::uuid[])
                        and coalesce(trim(email), '') like '%%@%%'""", (contactables,))}
        sin = [i for i in contactables if i not in con_correo]
        if sin:
            excluidos.setdefault("sin_email", []).extend(sin)
            contactables = [i for i in contactables if i in con_correo]
    return contactables, excluidos


def _motivos_para_no_enviar(conn, encuesta, mensaje, entorno=None, pedir=None):
    """Por qué no se puede enviar este mensaje ahora. Vacío si se puede."""
    motivos = []
    if encuesta["estado"] != "en_campo":
        motivos.append(
            "La encuesta está cerrada: no se envían mensajes. Reabrila para enviar."
            if encuesta["estado"] == "cerrada" else
            "La encuesta está en borrador: los mensajes se envían con la encuesta "
            "en campo.")
    if mensaje["canal"] == WHATSAPP:
        try:
            plantilla = _plantilla_aprobada(mensaje["plantilla"], mensaje["plantilla_idioma"],
                                            entorno=entorno, pedir=pedir)
            if mensaje.get("boton") == BOTON_FLOW:
                _exigir_flow_publicado(plantilla, entorno=entorno, pedir=pedir)
            motivos.extend(motivos_de_la_plantilla(mensaje, encuesta, plantilla))
        except DatosInvalidos as error:
            motivos.append(error.mensaje)
    else:
        from . import verificacion_contacto as vc

        try:
            vc.proveedor_de_envio(entorno, canal=vc.EMAIL)
        except Exception as error:  # noqa: BLE001
            motivos.append(getattr(error, "mensaje", None) or str(error))
    return motivos


def motivos_de_la_plantilla(mensaje, encuesta, plantilla):
    """R-CTL.1 / R-CTL.2 — lo que se vuelve a comprobar en cada envío contra
    la plantilla **vigente** en Meta y la URL de Alchemer **vigente** de la
    encuesta. Lo que se comprobó al guardar puede haber dejado de ser cierto:
    alguien cambió la URL de la encuesta o la plantilla en Meta, y WhatsApp
    mandaría a donde diga la plantilla mientras el correo arma el enlace con
    la URL de la encuesta. La casilla que deja **guardar** con una URL
    distinta no alcanza para **enviar**: si difieren ahora, algo cambió
    después."""
    motivos = []
    encabezado = encabezado_no_soportado(plantilla)
    if encabezado:
        motivos.append(encabezado)
    tipo_vigente = boton_de(plantilla)
    if mensaje.get("boton") == BOTON_URL and tipo_vigente != BOTON_URL:
        motivos.append("La plantilla cambió en Meta: ya no tiene el botón de URL con "
                       "que se guardó el mensaje. Revisá el mensaje antes de enviar.")
    distinta = url_distinta(tipo_vigente, plantilla.get("boton_url"),
                            encuesta.get("url_alchemer"))
    if distinta:
        motivos.append(distinta)
    return motivos


def comparacion_de_url(mensaje, encuesta, plantilla):
    """Las dos URL, completas, para mostrarlas una debajo de la otra."""
    boton = plantilla.get("boton_url") if plantilla else None
    if mensaje.get("canal") != WHATSAPP or not boton:
        return None
    return {"url_boton": boton.get("base") or boton.get("url"),
            "url_alchemer": encuesta.get("url_alchemer"),
            "coinciden": bool(boton.get("dinamico"))
            and boton.get("base") == encuesta.get("url_alchemer")}


def previa(conn, encuesta_id, mensaje_id, cual, entorno=None, pedir=None,
           id_persona=None):
    """R-CF.5 — a cuántos les va a llegar y quiénes quedan afuera, por
    motivo, antes de confirmar. Sale de la misma ruta que envía.

    R-SEG.3 — con `individual`, el de una persona: las mismas reglas, y si ya
    lo recibió, cuándo y en qué estado (`ya_recibio`)."""
    encuesta = encuestas.obtener(conn, encuesta_id)
    mensaje = obtener(conn, encuesta_id, mensaje_id)
    ids = publico(conn, encuesta_id, mensaje_id, cual, id_persona=id_persona)
    contactables, excluidos = _contactables(conn, ids, mensaje["canal"])
    ya = {str(f["id_persona"]) for f in db.todas(
        conn, """select distinct id_persona from envio
                  where encuesta_mensaje_id = %s and estado = any(%s)
                    and id_persona = any(%s::uuid[])""",
        (mensaje_id, list(RECIBIDOS), contactables))} if contactables else set()
    avisos = []
    ya_recibio = None
    if cual == INDIVIDUAL:
        # R-SEG.3 — se avisa con la fecha y el estado de su último envío de
        # este mensaje, y reenviar pide una confirmación explícita.
        ultimo = db.una(conn, """select enviado_en, estado, error from envio
                                  where encuesta_mensaje_id = %s and id_persona = %s
                                    and estado = any(%s)
                                  order by enviado_en desc, id desc limit 1""",
                        (mensaje_id, ids[0], list(RECIBIDOS)))
        if ultimo:
            ya_recibio = {"enviado_en": ultimo["enviado_en"].isoformat(),
                          "estado": ultimo["estado"],
                          "estado_etiqueta": ESTADOS_DE_SEGUIMIENTO[
                              seguimiento_de(ultimo["estado"])]}
            avisos.append(
                f"Esta persona ya recibió «{mensaje['nombre']}» el "
                f"{ultimo['enviado_en']:%d/%m/%Y %H:%M} (UTC) y está "
                f"«{ya_recibio['estado_etiqueta'].lower()}». Reenviarlo pide "
                f"confirmarlo.")
    elif ya:
        # Con «Todos» se puede querer reenviar; que sea una decisión vista.
        avisos.append(f"{len(ya)} persona(s) ya recibieron este mensaje y lo van a "
                      f"recibir de nuevo. Para no repetírselo, elegí «No enviado aún».")
    if mensaje["canal"] == CORREO:
        from . import correo

        hoy = correo.enviados_ultimas_24h(conn)
        if hoy + len(contactables) > LIMITE_DIARIO_CORREO:
            avisos.append(f"Google Workspace admite {LIMITE_DIARIO_CORREO} destinatarios "
                          f"por día y en las últimas 24 horas ya salieron {hoy}: parte "
                          f"del envío puede ser rechazada.")
    motivos = _motivos_para_no_enviar(conn, encuesta, mensaje, entorno, pedir)
    if not contactables:
        motivos.append(
            "Esta persona no puede recibir este mensaje: " + "; ".join(
                MOTIVOS_DE_EXCLUSION.get(m, m) for m, v in excluidos.items() if v) + "."
            if cual == INDIVIDUAL and excluidos else
            "Nadie del público elegido puede recibir este mensaje.")
    urls = None
    if mensaje["canal"] == WHATSAPP and mensaje.get("boton") != BOTON_FLOW:
        try:
            urls = comparacion_de_url(mensaje, encuesta, _plantilla_aprobada(
                mensaje["plantilla"], mensaje["plantilla_idioma"], entorno=entorno,
                pedir=pedir))
        except DatosInvalidos:
            urls = None
    return {
        # R-CTL.1 — las dos URL completas, una debajo de la otra.
        "urls": urls,
        "encuesta_id": encuesta_id, "mensaje": mensaje, "publico": cual,
        "publico_etiqueta": PUBLICOS.get(cual) or PUBLICO_INDIVIDUAL_ETIQUETA,
        "ya_recibio": ya_recibio,
        "en_el_publico": len(ids),
        "recibiran": len(contactables),
        "ya_recibieron": len(ya),
        "excluidos": {m: len(v) for m, v in excluidos.items()},
        "excluidos_total": sum(len(v) for v in excluidos.values()),
        "etiquetas": MOTIVOS_DE_EXCLUSION,
        "avisos": avisos,
        "motivos": motivos,
        "puede_enviar": not motivos,
        "_destinatarios": contactables,
    }


def lanzar(conn, encuesta_id, mensaje_id, cual, actor=None, solo_revisar=False,
           encolador=None, entorno=None, pedir=None, tamano_lote=None,
           id_persona=None, confirmar_reenvio=False):
    """`(status, cuerpo)`. Con `solo_revisar`, la vista previa —de la misma
    ruta que envía—. Sin él, encola el envío en lotes (Cloud Tasks).

    Un envío en curso del mismo mensaje no se lanza dos veces: el destino de
    la vía diferida es el mensaje, y el índice de la 0029 admite uno activo.

    R-SEG.3 — `individual` con `id_persona` es el envío a una persona de la
    convocatoria: el mismo camino (vista previa, reglas, `envio`, vía
    diferida), con su propio lanzamiento marcado como individual. Si ya lo
    recibió, enviar exige `confirmar_reenvio`.
    """
    vista = previa(conn, encuesta_id, mensaje_id, cual, entorno, pedir,
                   id_persona=id_persona)
    destinatarios = vista.pop("_destinatarios")
    if solo_revisar:
        vista["envio_en_curso"] = _en_curso(conn, mensaje_id)
        return 200, vista
    if not vista["puede_enviar"]:
        raise Conflicto("No se puede enviar este mensaje: " + " ".join(vista["motivos"]),
                        {"motivos": vista["motivos"]})
    if cual == INDIVIDUAL and vista["ya_recibio"] and not confirmar_reenvio:
        raise Conflicto(vista["avisos"][0], {"motivo": "ya_recibio",
                                             "ya_recibio": vista["ya_recibio"]})
    plan = {
        "operacion": OPERACION, "encuesta_id": encuesta_id, "mensaje_id": mensaje_id,
        "canal": vista["mensaje"]["canal"], "publico": cual,
        "individual": cual == INDIVIDUAL,
        "lanzado_por": getattr(actor, "email", None) or getattr(actor, "uid", None),
    }
    salida = diferida.encolar(
        conn, DESTINO, mensaje_id, plan, [{"id_persona": i} for i in destinatarios],
        actor=actor, tamano_lote=tamano_lote or MENSAJES_POR_LOTE, encolador=encolador)
    salida["recibiran"] = vista["recibiran"]
    print(f"[mensajes] encuesta={encuesta_id} mensaje={mensaje_id} publico={cual} "
          f"destinatarios={len(destinatarios)} trabajo={salida.get('trabajo_id')}", flush=True)
    return 202, salida


def _en_curso(conn, mensaje_id):
    """El envío activo de este mensaje, para la vista previa.

    D101 · R-ENV.1 — `trabajo_activo` devuelve el id como `trabajo_id`.
    Leerlo con la clave `id` daba un 500 justo cuando había un envío en curso, que es
    el caso que la pantalla tiene que explicar. Trae además si está trabado
    (R-ENV.2), para ofrecer reanudarlo o cerrarlo."""
    activo = diferida.trabajo_activo(conn, DESTINO, mensaje_id)
    if not activo:
        return None
    return {"trabajo_id": activo["trabajo_id"], "estado": activo["estado"],
            **diferida.trabado(conn, activo["trabajo_id"], activo["estado"])}


# ════════════════════════════════════════════════════════════════════
#  El lote: lo que corre la tarea de Cloud Tasks
# ════════════════════════════════════════════════════════════════════

def _textos(mensaje, encuesta, persona):
    valores = {NOMBRE_PANELISTA: (persona.get("nombre") or "").split(" ")[0]
               or NOMBRE_POR_DEFECTO,
               NOMBRE_ENCUESTA: encuesta["nombre"]}
    # R-CTL.3 — un texto fijo va tal cual, igual para todos.
    return [p["valor"] if isinstance(p, dict) else valores[p]
            for p in mensaje["parametros"]]


def correo_de(mensaje, encuesta, persona):
    """`(asunto, cuerpo)` del correo de una persona. `{nombre}`, `{encuesta}`
    y `{enlace}` se reemplazan; sin `{enlace}` en el cuerpo, va al final."""
    enlace = encuestas.enlace_de(encuesta, persona["id_persona"]) or ""
    reemplazos = {"{nombre}": (persona.get("nombre") or "").split(" ")[0]
                  or NOMBRE_POR_DEFECTO,
                  "{encuesta}": encuesta["nombre"], "{enlace}": enlace}
    asunto, cuerpo = mensaje["asunto"], mensaje["cuerpo"]
    if enlace and "{enlace}" not in cuerpo:
        cuerpo = f"{cuerpo}\n\n{enlace}"
    for clave, valor in reemplazos.items():
        asunto = asunto.replace(clave, valor)
        cuerpo = cuerpo.replace(clave, valor)
    return asunto, cuerpo


def _enviar_uno(conn, mensaje, encuesta, persona, entorno=None, pedir=None,
                enviador_correo=None):
    """`(estado, id_meta, error, codigo)` de un envío. No levanta por un fallo
    de la persona: se registra como fallido y el envío sigue. `codigo` es el
    de Meta (R-SEG.2), cuando lo hay."""
    if mensaje["canal"] == WHATSAPP and mensaje.get("boton") == BOTON_FLOW:
        # D87 — el Flow, como en R4.5: el `id_persona` es el `flow_token`, lo
        # que vuelve con las respuestas y hace que la ingesta mapee directo.
        try:
            resultado = whatsapp.enviar_flow(
                preferencias.normalizar_celular(persona["celular"]) or persona["celular"],
                mensaje["plantilla"], mensaje["plantilla_idioma"],
                flow_token=persona["id_persona"],
                textos=_textos(mensaje, encuesta, persona),
                indice=mensaje.get("_indice_boton", 0),
                entorno=entorno, pedir=pedir)
            return ACEPTADO, resultado.get("message_id"), None, None
        except whatsapp.SinConfigurar:
            raise
        except Exception as error:  # noqa: BLE001 — se registra, no se propaga
            return (FALLIDO, None, (getattr(error, "mensaje", None) or str(error))[:500],
                    codigo_de_meta(error))
    if mensaje["canal"] == WHATSAPP:
        try:
            resultado = whatsapp.enviar_plantilla(
                preferencias.normalizar_celular(persona["celular"]) or persona["celular"],
                mensaje["plantilla"], mensaje["plantilla_idioma"],
                textos=_textos(mensaje, encuesta, persona),
                id_persona=persona["id_persona"],
                boton_url=({"dinamico": True, "indice": mensaje.get("_indice_boton", 0)}
                           if mensaje["url_boton"] else None),
                entorno=entorno, pedir=pedir)
            return ACEPTADO, resultado.get("message_id"), None, None
        except whatsapp.SinConfigurar:
            raise
        except Exception as error:  # noqa: BLE001 — se registra, no se propaga
            return (FALLIDO, None, (getattr(error, "mensaje", None) or str(error))[:500],
                    codigo_de_meta(error))

    from . import correo, verificacion_contacto as vc

    asunto, cuerpo = correo_de(mensaje, encuesta, persona)
    try:
        enviador = enviador_correo or vc.proveedor_de_envio(entorno, canal=vc.EMAIL)
        vc.enviar_y_registrar(conn, enviador, vc.EMAIL, persona["email"].strip(),
                              persona["id_persona"], correo.MENSAJE_ENCUESTA,
                              asunto=asunto, cuerpo=cuerpo)
        return ACEPTADO, None, None, None
    except Exception as error:  # noqa: BLE001 — se registra, no se propaga
        # El motivo técnico queda en `envio_correo` (Cumplimiento → Contacto).
        return FALLIDO, None, (getattr(error, "mensaje", None) or str(error)
                               or "fallido")[:500], None


def procesar_lote(conn, plan, filas, trabajo_id=None, entorno=None, pedir=None,
                  enviador_correo=None):
    """Envía el mensaje a las personas del lote.

    El gate se reaplica acá, en cada lote. Cada persona se registra y se
    commitea apenas sale: si la tarea se corta y Cloud Tasks la reintenta,
    quien ya tiene su fila **en este trabajo** se saltea, así que nadie recibe
    dos veces el mismo envío.
    """
    mensaje = obtener(conn, plan["encuesta_id"], plan["mensaje_id"])
    encuesta = encuestas.obtener(conn, plan["encuesta_id"])
    if mensaje["canal"] == WHATSAPP:
        plantilla = _plantilla_aprobada(mensaje["plantilla"], mensaje["plantilla_idioma"],
                                        entorno=entorno, pedir=pedir)
        # R-CTL.1 / R-CTL.2 — lo mismo que la vista previa, otra vez en cada
        # lote: entre la previa y este lote la URL o la plantilla pudieron
        # cambiar. Si no cierra, el lote no manda nada y queda fallido.
        motivos = motivos_de_la_plantilla(mensaje, encuesta, plantilla)
        if motivos:
            raise DatosInvalidos("No se envía: " + " ".join(motivos),
                                 {"motivos": motivos, "urls": comparacion_de_url(
                                     mensaje, encuesta, plantilla)})
        if mensaje.get("boton") == BOTON_FLOW:
            mensaje["_indice_boton"] = _indice_del_boton_de_flow(plantilla)
        elif mensaje["url_boton"]:
            mensaje["_indice_boton"] = (plantilla.get("boton_url") or {}).get("indice", 0)

    ids = [str(f["id_persona"]) for f in filas]
    contactables, excluidos = _contactables(conn, ids, mensaje["canal"])
    ya_en_este = {str(f["id_persona"]) for f in db.todas(
        conn, "select id_persona from envio where trabajo_id = %s", (trabajo_id,))} \
        if trabajo_id is not None else set()
    if plan.get("publico") == NO_ENVIADO and contactables:
        # Entre la vista previa y este lote pudo salir otro envío.
        ya_en_este |= {str(f["id_persona"]) for f in db.todas(
            conn, """select distinct id_persona from envio
                      where encuesta_mensaje_id = %s and estado = any(%s)
                        and id_persona = any(%s::uuid[])""",
            (mensaje["id"], list(RECIBIDOS), contactables))}
    personas = {str(f["id_persona"]): {**f, "id_persona": str(f["id_persona"])}
                for f in db.todas(
                    conn, """select id_persona, nombre, email, celular from persona
                              where id_persona = any(%s::uuid[])""", (contactables,))}

    enviados = fallidos = salteados = 0
    for id_persona in contactables:
        if id_persona in ya_en_este:
            salteados += 1
            continue
        estado, id_meta, error, codigo = _enviar_uno(
            conn, mensaje, encuesta, personas[id_persona], entorno, pedir, enviador_correo)
        envio = db.una(
            conn,
            """insert into envio (encuesta_mensaje_id, id_persona, canal, trabajo_id,
                                  lanzado_por, estado, id_mensaje_meta, error, error_codigo)
               values (%s, %s, %s, %s, %s, %s, %s, %s, %s) returning id""",
            (mensaje["id"], id_persona, mensaje["canal"], trabajo_id,
             plan.get("lanzado_por"), estado, id_meta, error, codigo))
        if estado == ACEPTADO:
            enviados += 1
            _convocar_con_el_primero(conn, encuesta["id"], id_persona, mensaje["id"])
        else:
            fallidos += 1
            if mensaje["canal"] == WHATSAPP:
                marcar_sin_whatsapp(conn, id_persona, codigo, envio["id"],
                                    celular=personas[id_persona].get("celular"))
        conn.commit()
    return {"enviados": enviados, "fallidos": fallidos, "salteados": salteados,
            "excluidos_al_enviar": sum(len(v) for v in excluidos.values()),
            "operacion": OPERACION, "mensaje_id": mensaje["id"]}


def _indice_del_boton_de_flow(plantilla):
    """La posición del botón de Flow en la plantilla (Meta la pide al enviar)."""
    return int(plantilla.get("indice_flow") or 0)


def _convocar_con_el_primero(conn, encuesta_id, id_persona, mensaje_id=None):
    """R-CF.6 — el primer mensaje que recibe una persona en una encuesta la
    convoca, con esa fecha. Los siguientes no: no inflan la fatiga. A quien
    ya respondió no se lo convoca con un agradecimiento.

    Se llama con el envío actual ya registrado, así que «el primero» es que
    sea el único recibido de esa persona en toda la encuesta."""
    db.ejecutar(
        conn,
        """update participacion pa
              set convocado = true, convocado_en = now()
            where pa.encuesta_id = %s and pa.id_persona = %s
              and not pa.respondio
              and (select count(*) from envio e
                     join encuesta_mensaje m on m.id = e.encuesta_mensaje_id
                    where m.encuesta_id = pa.encuesta_id
                      and e.id_persona = pa.id_persona
                      and e.estado = any(%s)) = 1""",
        (encuesta_id, id_persona, list(RECIBIDOS)))


# ════════════════════════════════════════════════════════════════════
#  R-CF.6 · El registro, por panelista
# ════════════════════════════════════════════════════════════════════


def envios_por_persona(conn, encuesta_id, ids_persona=None):
    """`{id_persona: [{mensaje, canal, enviado_en, estado, error}]}` de una
    encuesta: lo que la sección de convocatoria muestra por panelista. Con
    `ids_persona`, solo los de esas personas (la página que se muestra)."""
    salida = {}
    if ids_persona is not None and not ids_persona:
        return salida
    for f in db.todas(
            conn,
            """select e.id_persona, e.encuesta_mensaje_id, m.nombre as mensaje, e.canal,
                      e.enviado_en, e.actualizado_en, e.estado, e.error, e.error_codigo
                 from envio e join encuesta_mensaje m on m.id = e.encuesta_mensaje_id
                where m.encuesta_id = %s
                  and (%s::uuid[] is null or e.id_persona = any(%s::uuid[]))
                order by e.enviado_en, e.id""",
            (encuesta_id, ids_persona, ids_persona)):
        salida.setdefault(str(f["id_persona"]), []).append({
            "mensaje_id": f["encuesta_mensaje_id"],
            "mensaje": f["mensaje"], "canal": f["canal"],
            "enviado_en": f["enviado_en"].isoformat(),
            "actualizado_en": f["actualizado_en"].isoformat(), "estado": f["estado"],
            "error": f["error"], "error_codigo": f["error_codigo"]})
    return salida


def estado_de_mensaje(envios, mensaje_id):
    """R-SEG.1 — el estado de seguimiento de una persona con un mensaje: su
    **último** envío de ese mensaje (`envios` viene en orden de envío). Si
    falló, con el motivo en palabras."""
    propios = [e for e in envios if e["mensaje_id"] == mensaje_id]
    if not propios:
        return {"estado": NO_ENVIADO_AUN,
                "etiqueta": ESTADOS_DE_SEGUIMIENTO[NO_ENVIADO_AUN]}
    ultimo = propios[-1]
    estado = seguimiento_de(ultimo["estado"])
    salida = {"estado": estado, "etiqueta": ESTADOS_DE_SEGUIMIENTO[estado],
              "enviado_en": ultimo["enviado_en"], "actualizado_en": ultimo["actualizado_en"],
              "envios": len(propios)}
    if estado == FALLIDO:
        clave, etiqueta = motivo_de(ultimo.get("error_codigo"), ultimo.get("error"))
        salida.update(motivo=clave, motivo_etiqueta=etiqueta, error=ultimo.get("error"))
    return salida


def condicion_de_estados(estados):
    """R-SEG.1 — el fragmento SQL que filtra la participación (`pa`) por el
    estado del **último** envío del mensaje `%(mensaje)s`. Usa los parámetros
    `%(estados_envio)s` (los de `envio`) y `%(incluye_no_enviado)s`."""
    return """(case when (select e.estado from envio e
                           where e.encuesta_mensaje_id = %(mensaje)s
                             and e.id_persona = pa.id_persona
                           order by e.enviado_en desc, e.id desc limit 1) is null
                   then %(incluye_no_enviado)s
                   else (select e.estado from envio e
                          where e.encuesta_mensaje_id = %(mensaje)s
                            and e.id_persona = pa.id_persona
                          order by e.enviado_en desc, e.id desc limit 1)
                        = any(%(estados_envio)s)
              end)"""


def parametros_de_estados(estados):
    return {"estados_envio": [ESTADO_DE_SEGUIMIENTO[e] for e in estados
                              if e in ESTADO_DE_SEGUIMIENTO],
            "incluye_no_enviado": NO_ENVIADO_AUN in estados}


def conteos_por_estado(conn, mensaje_ids):
    """`{mensaje_id: {estado_de_seguimiento: personas}}` por el último envío
    de cada persona (P1: los contadores que llevan a la convocatoria
    filtrada). Sin «no enviado»: eso depende de la audiencia."""
    if not mensaje_ids:
        return {}
    salida = {}
    for f in db.todas(
            conn,
            """select encuesta_mensaje_id, estado, count(*)::int as n
                 from (select distinct on (encuesta_mensaje_id, id_persona)
                              encuesta_mensaje_id, id_persona, estado
                         from envio where encuesta_mensaje_id = any(%s)
                        order by encuesta_mensaje_id, id_persona, enviado_en desc, id desc) u
                group by 1, 2""", (list(mensaje_ids),)):
        salida.setdefault(f["encuesta_mensaje_id"], {})[seguimiento_de(f["estado"])] = f["n"]
    return salida


# ════════════════════════════════════════════════════════════════════
#  P1 (D104) · Números sin WhatsApp
# ════════════════════════════════════════════════════════════════════

def _e164(celular):
    return preferencias.normalizar_celular(celular) if celular else None


def marcar_sin_whatsapp(conn, id_persona, codigo, envio_id=None, celular=None):
    """Si Meta dijo que el número no tiene WhatsApp, lo marca para esa
    persona. La marca es del **número**: si la persona lo cambia, deja de
    excluirla. Sin código 131026 no hace nada."""
    if str(codigo or "") != SIN_WHATSAPP:
        return 0
    if celular is None:
        fila = db.una(conn, "select celular from persona where id_persona = %s",
                      (str(id_persona),))
        celular = fila["celular"] if fila else None
    numero = _e164(celular)
    if not numero:
        return 0
    return db.ejecutar(
        conn,
        """insert into celular_sin_whatsapp (id_persona, celular, error_codigo, envio_id)
           values (%s, %s, %s, %s)
           on conflict (id_persona, celular) do update
                 set detectado_en = now(), envio_id = excluded.envio_id""",
        (str(id_persona), numero, str(codigo), envio_id))


def desmarcar_sin_whatsapp(conn, id_persona):
    """Una entrega posterior desmiente la marca: se borra."""
    return db.ejecutar(conn, "delete from celular_sin_whatsapp where id_persona = %s",
                       (str(id_persona),))


def numeros_sin_whatsapp(conn, ids_persona):
    """Los `id_persona` cuyo celular **actual** está marcado sin WhatsApp."""
    if not ids_persona:
        return set()
    salida = set()
    for f in db.todas(
            conn,
            """select s.id_persona, s.celular as marcado, p.celular
                 from celular_sin_whatsapp s join persona p on p.id_persona = s.id_persona
                where s.id_persona = any(%s::uuid[])""", (list(ids_persona),)):
        if _e164(f["celular"]) == f["marcado"]:
            salida.add(str(f["id_persona"]))
    return salida


def sin_whatsapp_de(conn, id_persona):
    """Para la ficha: si el número actual de la persona está marcado, desde
    cuándo. Sin el número: la ficha es seudónima."""
    for f in db.todas(
            conn,
            """select s.celular as marcado, s.detectado_en, s.error_codigo, p.celular
                 from celular_sin_whatsapp s join persona p on p.id_persona = s.id_persona
                where s.id_persona = %s order by s.detectado_en desc""", (str(id_persona),)):
        if _e164(f["celular"]) == f["marcado"]:
            return {"detectado_en": f["detectado_en"].isoformat(),
                    "motivo": MOTIVOS_DE_META.get(f["error_codigo"] or SIN_WHATSAPP)}
    return None


# ════════════════════════════════════════════════════════════════════
#  R-SEG.2 (D104) · La vista por envío
# ════════════════════════════════════════════════════════════════════

# Los envíos de antes de que cada uno guardara su lanzamiento (los que migró
# la 0036 desde la sección vieja de Flow) se muestran juntos.
SIN_LANZAMIENTO = "anteriores"
POR_PAGINA_DESTINATARIOS = 50


def enmascarar_celular(celular):
    """`+59899123456` → `+598 •••• 456`. Lo ven así quienes no ven los datos
    de contacto en la ficha."""
    numero = _e164(celular) or (celular or "").strip()
    if not numero:
        return None
    if len(numero) <= 7:
        return "•" * len(numero)
    return f"{numero[:4]} •••• {numero[-3:]}"


def _contadores(filas):
    salida = {e: 0 for e in (ENVIADO, ENTREGADO, LEIDO, FALLIDO)}
    for f in filas:
        salida[seguimiento_de(f["estado"])] = salida.get(seguimiento_de(f["estado"]), 0) + f["n"]
    return salida


def lanzamientos(conn, encuesta_id, mensaje_id):
    """Cada lanzamiento de un mensaje (un trabajo de la vía diferida): cuándo,
    quién, a qué público, cuántos destinatarios y cuántos en cada estado. El
    más nuevo primero."""
    obtener(conn, encuesta_id, mensaje_id)
    trabajos = db.todas(
        conn,
        """select id, creado_en, estado, filas_total, plan
             from ingesta_trabajo
            where destino_tipo = %s and destino_id = %s
            order by creado_en desc, id desc""", (DESTINO, mensaje_id))
    conteos = {}
    for f in db.todas(
            conn,
            """select trabajo_id, estado, count(*)::int as n from envio
                where encuesta_mensaje_id = %s group by 1, 2""", (mensaje_id,)):
        conteos.setdefault(f["trabajo_id"], []).append(f)
    salida = []
    for t in trabajos:
        plan = t["plan"] or {}
        filas = conteos.get(t["id"], [])
        publico_ = plan.get("publico")
        salida.append({
            "trabajo_id": t["id"], "creado_en": t["creado_en"].isoformat(),
            "estado": t["estado"], "lanzado_por": plan.get("lanzado_por"),
            "publico": publico_,
            "publico_etiqueta": PUBLICOS.get(publico_) or (
                PUBLICO_INDIVIDUAL_ETIQUETA if publico_ == INDIVIDUAL else publico_),
            "individual": bool(plan.get("individual")) or publico_ == INDIVIDUAL,
            "destinatarios": t["filas_total"],
            "registrados": sum(f["n"] for f in filas),
            "por_estado": _contadores(filas),
        })
    if None in conteos:
        filas = conteos[None]
        salida.append({
            "trabajo_id": SIN_LANZAMIENTO, "creado_en": None, "estado": "terminada",
            "lanzado_por": None, "publico": None,
            "publico_etiqueta": "Envíos anteriores al registro por lanzamiento",
            "individual": False, "destinatarios": sum(f["n"] for f in filas),
            "registrados": sum(f["n"] for f in filas), "por_estado": _contadores(filas)})
    return salida


def _trabajo_del_mensaje(conn, mensaje_id, trabajo_id):
    if str(trabajo_id) == SIN_LANZAMIENTO:
        return None
    try:
        trabajo_id = int(trabajo_id)
    except (TypeError, ValueError):
        raise DatosInvalidos(f"Lanzamiento inválido: {trabajo_id!r}.") from None
    if not db.una(conn, """select 1 as hay from ingesta_trabajo
                            where id = %s and destino_tipo = %s and destino_id = %s""",
                  (trabajo_id, DESTINO, mensaje_id)):
        raise NoEncontrado(f"El lanzamiento {trabajo_id} no es de ese mensaje.")
    return trabajo_id


def _filas_de_destinatarios(conn, mensaje_id, trabajo_id, estados=None, buscar=None):
    donde = ["e.encuesta_mensaje_id = %(mensaje)s",
             "e.trabajo_id is null" if trabajo_id is None else "e.trabajo_id = %(trabajo)s"]
    if estados:
        donde.append("e.estado = any(%(estados)s)")
    filas = db.todas(
        conn,
        f"""select e.id, e.id_persona, e.estado, e.enviado_en, e.actualizado_en, e.error,
                   e.error_codigo, e.canal, p.nombre, p.celular, p.email
              from envio e join persona p on p.id_persona = e.id_persona
             where {' and '.join(donde)}
             order by p.nombre nulls last, e.id""",
        {"mensaje": mensaje_id, "trabajo": trabajo_id,
         "estados": [ESTADO_DE_SEGUIMIENTO[e] for e in estados or []
                     if e in ESTADO_DE_SEGUIMIENTO]})
    texto = (buscar or "").strip().lower()
    if texto:
        digitos = "".join(c for c in texto if c.isdigit())
        filas = [f for f in filas
                 if texto in (f["nombre"] or "").lower()
                 or (digitos and len(digitos) >= 3
                     and digitos in "".join(c for c in (f["celular"] or "") if c.isdigit()))]
    return filas


def _destinatario(f, celular_completo):
    estado = seguimiento_de(f["estado"])
    clave, etiqueta = (motivo_de(f["error_codigo"], f["error"]) if estado == FALLIDO
                       else (None, None))
    celular = ((_e164(f["celular"]) or f["celular"]) if celular_completo
               else enmascarar_celular(f["celular"]))
    correo = f["email"] if celular_completo else _enmascarar_correo(f["email"])
    return {
        "id_persona": str(f["id_persona"]), "nombre": f["nombre"],
        # Por donde salió: el celular en WhatsApp, el correo en un correo.
        "contacto": correo if f["canal"] == CORREO else celular,
        "celular": celular,
        "estado": estado, "estado_etiqueta": ESTADOS_DE_SEGUIMIENTO[estado],
        "enviado_en": f["enviado_en"].isoformat(),
        "actualizado_en": f["actualizado_en"].isoformat(),
        "error": f["error"] if estado == FALLIDO else None,
        "motivo": clave, "motivo_etiqueta": etiqueta,
    }


def _enmascarar_correo(correo):
    if not correo or "@" not in correo:
        return None
    usuario, dominio = correo.split("@", 1)
    return f"{usuario[:1]}•••@{dominio}"


def destinatarios(conn, encuesta_id, mensaje_id, trabajo_id, estados=None, buscar=None,
                  pagina=1, por_pagina=None, celular_completo=False):
    """Los destinatarios de un lanzamiento: nombre, celular, estado, último
    cambio y, si falló, el motivo. Los fallidos se agrupan por motivo, con los
    códigos de Meta en palabras. El celular completo lo ve quien ve los datos
    de contacto en la ficha (`celular_completo`); el resto, enmascarado."""
    mensaje = obtener(conn, encuesta_id, mensaje_id)
    trabajo = _trabajo_del_mensaje(conn, mensaje_id, trabajo_id)
    estados = normalizar_estados(estados)
    if NO_ENVIADO_AUN in estados:
        raise DatosInvalidos("En un lanzamiento todos tienen un envío: «no enviado» "
                             "se filtra desde la convocatoria.")
    todas = _filas_de_destinatarios(conn, mensaje_id, trabajo)
    filas = _filas_de_destinatarios(conn, mensaje_id, trabajo, estados, buscar)
    por_pagina = max(1, min(int(por_pagina or POR_PAGINA_DESTINATARIOS), 200))
    pagina = max(1, int(pagina or 1))
    grupos = {}
    for f in todas:
        if f["estado"] == FALLIDO:
            clave, etiqueta = motivo_de(f["error_codigo"], f["error"])
            grupo = grupos.setdefault(clave, {"motivo": clave, "etiqueta": etiqueta,
                                              "personas": 0})
            grupo["personas"] += 1
    total = len(filas)
    return {
        "mensaje": {"id": mensaje["id"], "nombre": mensaje["nombre"],
                    "canal": mensaje["canal"]},
        "trabajo_id": trabajo if trabajo is not None else SIN_LANZAMIENTO,
        "items": [_destinatario(f, celular_completo)
                  for f in filas[(pagina - 1) * por_pagina: pagina * por_pagina]],
        "total": total, "pagina": pagina, "por_pagina": por_pagina,
        "paginas": max(1, -(-total // por_pagina)),
        "por_estado": _contadores([{"estado": f["estado"], "n": 1} for f in todas]),
        "fallidos_por_motivo": sorted(grupos.values(), key=lambda g: -g["personas"]),
        "celular_completo": celular_completo,
        "estados": ESTADOS_DE_SEGUIMIENTO,
    }


def exportar_destinatarios(conn, encuesta_id, mensaje_id, trabajo_id, estados=None,
                           buscar=None, celular_completo=False, actor=None):
    """El CSV de los destinatarios de un lanzamiento, con el filtro que se ve.
    Lleva celulares (completos o enmascarados): cada exportación queda en
    `envio_exportacion`."""
    mensaje = obtener(conn, encuesta_id, mensaje_id)
    trabajo = _trabajo_del_mensaje(conn, mensaje_id, trabajo_id)
    estados = normalizar_estados(estados)
    filas = [_destinatario(f, celular_completo) for f in _filas_de_destinatarios(
        conn, mensaje_id, trabajo, estados, buscar)]
    salida = io.StringIO()
    escritor = csv.writer(salida)
    escritor.writerow(["id_persona", "nombre", "contacto", "estado", "enviado_en",
                       "ultimo_cambio", "motivo", "error"])
    for f in filas:
        escritor.writerow([f["id_persona"], f["nombre"] or "", f["contacto"] or "",
                           f["estado_etiqueta"], f["enviado_en"], f["actualizado_en"],
                           f["motivo_etiqueta"] or "", f["error"] or ""])
    db.ejecutar(
        conn,
        """insert into envio_exportacion (actor_uid, actor_email, encuesta_mensaje_id,
                                          trabajo_id, filtro, filas, celular_completo)
           values (%s, %s, %s, %s, %s::jsonb, %s, %s)""",
        (getattr(actor, "uid", None), getattr(actor, "email", None), mensaje_id, trabajo,
         json.dumps({"estados": estados, "buscar": buscar or None}), len(filas),
         bool(celular_completo)))
    return {"csv": salida.getvalue(), "filas": len(filas),
            "nombre": f"envio_{mensaje['id']}_{trabajo or SIN_LANZAMIENTO}_"
                      f"{datetime.now(timezone.utc):%Y%m%d}.csv"}


# ════════════════════════════════════════════════════════════════════
#  R-SEG.4 (D105) · Envíos de prueba
# ════════════════════════════════════════════════════════════════════

# Lo que va en el botón de una prueba: nunca el `id_persona` de un panelista.
# Si el botón llevara un id real, una respuesta de prueba se ingestaría como
# si fuera de esa persona.
VALOR_DE_PRUEBA = "prueba"
PRUEBAS_POR_DIA = 10
ZONA_HORARIA = "America/Montevideo"


def pruebas_por_dia(entorno=None):
    entorno = os.environ if entorno is None else entorno
    try:
        return max(1, int(entorno.get("MENSAJE_PRUEBAS_POR_DIA") or PRUEBAS_POR_DIA))
    except (TypeError, ValueError):
        return PRUEBAS_POR_DIA


def _pruebas_de_hoy(conn, mensaje_id):
    return db.una(
        conn,
        """select count(*)::int as n from envio_prueba
            where encuesta_mensaje_id = %s
              and enviado_en >= (date_trunc('day', now() at time zone %s) at time zone %s)""",
        (mensaje_id, ZONA_HORARIA, ZONA_HORARIA))["n"]


def _serializar_prueba(f):
    return {"id": f["id"], "celular": f["celular"], "nombre": f["nombre"],
            "actor": f["actor_email"] or f["actor_uid"],
            "enviado_en": f["enviado_en"].isoformat(),
            "actualizado_en": f["actualizado_en"].isoformat(),
            "estado": f["estado"],
            "estado_etiqueta": ESTADOS_DE_SEGUIMIENTO[seguimiento_de(f["estado"])],
            "error": f["error"],
            "motivo_etiqueta": motivo_de(f["error_codigo"], f["error"])[1]
            if f["estado"] == FALLIDO else None}


def pruebas(conn, encuesta_id, mensaje_id, entorno=None):
    """Los envíos de prueba de un mensaje (los últimos 20) y cuántos quedan
    hoy."""
    obtener(conn, encuesta_id, mensaje_id)
    tope = pruebas_por_dia(entorno)
    return {"items": [_serializar_prueba(f) for f in db.todas(
                conn, """select * from envio_prueba where encuesta_mensaje_id = %s
                          order by enviado_en desc, id desc limit 20""", (mensaje_id,))],
            "tope_diario": tope,
            "restantes_hoy": max(0, tope - _pruebas_de_hoy(conn, mensaje_id))}


def enviar_prueba(conn, encuesta_id, mensaje_id, celular, nombre=None, actor=None,
                  entorno=None, pedir=None):
    """Manda el mensaje a un número de prueba.

    No crea persona, participación ni convocatoria; el botón lleva
    `VALOR_DE_PRUEBA`, nunca un `id_persona`; no cuenta en los contadores ni
    en los públicos (queda en `envio_prueba`, no en `envio`). Tiene un tope
    por mensaje y por día, para que no sea un envío masivo encubierto.

    Es la excepción deliberada a «no se mandan mensajes dentro de la
    request»: es **un** mensaje, a un número que no es de nadie del panel, y
    lo que quien prueba quiere ver es si Meta lo aceptó. Un fallo de Meta no
    levanta: queda registrado como fallido, con su motivo.
    """
    encuesta = encuestas.obtener(conn, encuesta_id)
    mensaje = obtener(conn, encuesta_id, mensaje_id)
    if mensaje["canal"] != WHATSAPP:
        raise DatosInvalidos("El envío de prueba es para mensajes de WhatsApp.",
                             {"motivo": "canal"})
    numero = _e164(celular)
    if not numero:
        raise DatosInvalidos("El número de prueba no es un celular válido.",
                             {"campo": "celular"})
    nombre = (nombre or "").strip()[:60] or None
    # El tope se cuenta con el mensaje bloqueado: dos pruebas a la vez no lo
    # pasan de largo.
    db.una(conn, "select id from encuesta_mensaje where id = %s for update", (mensaje_id,))
    tope = pruebas_por_dia(entorno)
    if _pruebas_de_hoy(conn, mensaje_id) >= tope:
        conn.rollback()
        raise Conflicto(f"Ya se mandaron {tope} pruebas de «{mensaje['nombre']}» hoy, que "
                        f"es el tope diario: la prueba no es un envío.",
                        {"motivo": "tope_de_pruebas", "tope_diario": tope})
    plantilla = _plantilla_aprobada(mensaje["plantilla"], mensaje["plantilla_idioma"],
                                    entorno=entorno, pedir=pedir)
    encabezado = encabezado_no_soportado(plantilla)
    if encabezado:
        raise DatosInvalidos(encabezado, {"motivo": "encabezado_no_soportado"})
    avisos = [m for m in motivos_de_la_plantilla(mensaje, encuesta, plantilla)
              if m != encabezado]
    persona = {"id_persona": VALOR_DE_PRUEBA, "nombre": nombre}
    textos = _textos(mensaje, encuesta, persona)
    estado, id_meta, error, codigo = ACEPTADO, None, None, None
    try:
        if mensaje.get("boton") == BOTON_FLOW:
            _exigir_flow_publicado(plantilla, entorno=entorno, pedir=pedir)
            resultado = whatsapp.enviar_flow(
                numero, mensaje["plantilla"], mensaje["plantilla_idioma"],
                flow_token=VALOR_DE_PRUEBA, textos=textos,
                indice=_indice_del_boton_de_flow(plantilla), entorno=entorno, pedir=pedir)
        else:
            resultado = whatsapp.enviar_plantilla(
                numero, mensaje["plantilla"], mensaje["plantilla_idioma"], textos=textos,
                id_persona=VALOR_DE_PRUEBA,
                boton_url=({"dinamico": True,
                            "indice": (plantilla.get("boton_url") or {}).get("indice", 0)}
                           if mensaje["url_boton"] else None),
                entorno=entorno, pedir=pedir)
        id_meta = resultado.get("message_id")
    except (whatsapp.SinConfigurar, DatosInvalidos):
        raise
    except Exception as falla:  # noqa: BLE001 — se registra, no se propaga
        estado, error = FALLIDO, (getattr(falla, "mensaje", None) or str(falla))[:500]
        codigo = codigo_de_meta(falla)
    fila = db.una(
        conn,
        """insert into envio_prueba (encuesta_mensaje_id, celular, nombre, actor_uid,
                                     actor_email, estado, id_mensaje_meta, error, error_codigo)
           values (%s, %s, %s, %s, %s, %s, %s, %s, %s) returning *""",
        (mensaje_id, numero, nombre, getattr(actor, "uid", None),
         getattr(actor, "email", None), estado, id_meta, error, codigo))
    conn.commit()
    print(f"[mensajes] prueba encuesta={encuesta_id} mensaje={mensaje_id} "
          f"estado={estado} codigo={codigo or '-'}", flush=True)
    salida = _serializar_prueba(fila)
    salida["avisos"] = avisos
    salida["restantes_hoy"] = max(0, tope - _pruebas_de_hoy(conn, mensaje_id))
    return salida

