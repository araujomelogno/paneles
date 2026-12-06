"""Verificación de que el esquema desplegado tiene lo que el código espera.

Las migraciones se aplican a mano contra cada instancia de Cloud SQL (ver los
manuales de despliegue). Eso deja abierta una falla silenciosa: si alguna no se
aplicó, el sistema arranca igual, la mayoría de las pantallas funcionan, y la
que necesitaba el objeto que falta se cae con un error de Postgres que solo
aparece en los logs del servidor. Al usuario le llega «Error interno del
servidor», que no le dice nada y no le permite hacer nada.

Este módulo cierra ese hueco por los dos lados:

* `verificar` compara lo que hay en la base con lo que el código espera, y
  devuelve qué falta y qué migración lo crea. Se expone en una ruta y se
  muestra en la pantalla de Cumplimiento.
* `explicar_error` traduce el error de Postgres a una frase accionable, para
  que el 500 diga cuál es el archivo que hay que aplicar en lugar de callarse.

**Por qué la lista está acá y no se lee de los `.sql`.** Sería preferible
derivarla de las propias migraciones, que es la fuente de verdad. Pero la
carpeta `db/` no se despliega con la función —el `source` de Cloud Functions es
`functions/`— así que en producción esos archivos no existen. La lista se
declara acá y una prueba comprueba que coincida con lo que las migraciones
crean realmente, que es la forma de que no se desactualice.
"""

import re

# Migración → objetos que crea. Un objeto con punto (`tabla.columna`) es una
# columna; el resto son tablas o vistas, que a estos efectos son lo mismo:
# algo que tiene que existir para que una consulta no falle.
MIGRACIONES_BOVEDA = (
    ("0001_init.sql", (
        "persona", "alias_origen", "v_demografia", "panel", "membresia",
        "consentimiento", "encuesta", "participacion", "objetivo_composicion",
        "puntos_movimiento", "catalogo_premio", "canje",
    )),
    ("0002_revision_alta.sql", ("alta_en_revision",)),
    ("0003_baja_persona.sql", ("persona_borrada",)),
    ("0004_fase2.sql", ("consulta_guardada", "usuario_auditoria", "reidentificacion")),
    ("0005_fase3.sql", (
        "umbral_fatiga", "bono_puntos", "texto_consentimiento", "inscripcion",
        "persona.estado", "participacion.duracion_segundos",
        "participacion.calidad_detalle", "participacion.calidad_revisada_por",
        "encuesta.umbral_speeder_segundos", "encuesta.umbral_straightliner",
        "encuesta.puntos_participacion", "puntos_movimiento.origen_movimiento_id",
        "puntos_movimiento.vencido", "canje.movimiento_id", "canje.resuelto_en",
        "canje.resuelto_por", "canje.nota", "panel.origen",
        "panel.origen_definicion", "panel.origen_consulta_id", "panel.creado_por",
        "participacion.calidad_evaluada_en", "participacion.calidad_revisada_en",
        "participacion.calidad_motivo_revision",
    )),
    ("0006_participacion_por_importacion.sql", ("participacion.origen",)),
    ("0007_carga_sin_panel.sql", ("carga",)),
    ("0008_atributos_demograficos.sql", (
        "atributo_demografico", "atributo_categoria", "persona_atributo",
        "atributo_auditoria", "v_atributo_persona",
        # `v_demografia` **no** va acá aunque la 0008 la reescriba sobre el
        # catálogo: la vista existe desde la 0001, así que preguntarle a la
        # base si está no distingue una migración de la otra y daría la 0008
        # por aplicada sin haber corrido. Lo detectable de esta migración son
        # las cuatro relaciones de arriba.
    )),
    ("0009_fase4_contacto.sql", (
        "preferencia_canal", "verificacion_contacto",
        "inscripcion.celular_verificado", "inscripcion.email_verificado",
        "inscripcion.canales", "inscripcion.version_texto_canales",
        "encuesta.flow_id", "encuesta.flow_plantilla", "encuesta.flow_idioma",
        "participacion.enviado_en", "participacion.envio_estado",
        "participacion.envio_error",
    )),
    ("0010_fase4_historial_atributos.sql", (
        "persona_atributo.desde", "persona_atributo.hasta",
        # La función es lo que importa de esta migración: es la única
        # implementación de la resolución de atributos, y las dos vistas son
        # llamadas suyas. Si faltara, las columnas estarían y todo lo que
        # segmenta seguiría roto.
        "f_atributo_persona()",
        # `v_atributo_persona` y `v_demografia` **no** van acá: la 0010 las
        # tira y las rehace sobre la función nueva, pero existen desde antes
        # (0001 y 0008). Declararlas daría esta migración por aplicada sin
        # haber corrido, que es justo el estado peligroso: las vistas
        # andarían y la función que resuelve los atributos no estaría.
    )),
    ("0011_fase4_inteligencia.sql", ("serie_auditoria", "peso_optimizador")),
    # ── Fase 5 ──
    ("0012_fase5_catalogo_finalidades.sql", (
        "finalidad_consentimiento", "v_finalidad",
        "v_texto_consentimiento_activo",
    )),
    ("0013_fase5_finalidades_cualitativo.sql", (
        "consentimiento.ref_estudio",
        # Las tres reglas del consentimiento hechas valer en la base. Sin
        # ellas las columnas estarían y no habría nada que las respetara.
        "consentimiento_valida_ambito()", "consentimiento_exige_texto()",
        "inscripcion_valida_finalidades()",
    )),
    ("0014_fase5_superficie_externa.sql", (
        "sistema_consumidor", "reidentificacion.sistema",
        "usuario_auditoria.sistema",
        # El gate legal. La vista es una fachada de la función: si faltara la
        # función, la vista tampoco estaría, pero se declaran las dos porque
        # es la función la que lleva el gate adentro.
        "f_persona_convocable()", "v_persona_convocable",
        "v_fatiga_panelista",
        "contacto_para_convocatoria()", "sistema_de_la_conexion()",
        "borrado_pendiente", "v_borrados_sin_confirmar",
        "generar_borrados_pendientes()", "mis_borrados_pendientes()",
        "confirmar_borrado()", "reportar_error_de_borrado()",
    )),
    ("0015_catalogo_acciones_usuario.sql", (
        "accion_usuario", "v_usuario_auditoria",
    )),
    ("0016_convocatoria_externa.sql", (
        "convocatoria_externa", "declarar_convocatoria()",
        "purgar_convocatorias_externas()",
    )),
    # ── Fase 6 ──
    ("0017_fase6_portal_panelista.sql", (
        "atributo_demografico.editable_por_panelista",
        "atributo_editable_coherente()",
        "cuenta_panelista", "acceso_portal",
        "canje.aprobado_por", "canje.aprobado_en", "v_canje_panelista",
    )),
    ("0018_r6_1a_acceso_con_contrasena.sql", (
        "acceso_portal.motivo", "acceso_portal.emitido_por",
        "acceso_portal.emitido_por_email",
        "motivo_acceso_portal", "v_acceso_portal",
    )),
    # ── Ingesta diferida ──
    ("0019_ingesta_diferida.sql", (
        "estado_ingesta", "estado_lote_ingesta",
        "ingesta_trabajo", "ingesta_lote", "v_ingesta_progreso",
        "purgar_ingestas_terminadas()",
    )),
    # ── Fase 7 ──
    ("0020_motivos_reidentificacion.sql", (
        "motivo_reidentificacion", "v_reidentificacion",
    )),
    # La 0021 tira y rehace `v_persona_convocable` y su función (una fila por
    # persona): eso no se puede ver desde afuera, porque existían antes. Lo
    # detectable es la relación nueva por consentimiento.
    ("0021_persona_convocable_una_fila.sql", (
        "f_persona_finalidad_vigente()", "v_persona_finalidad_vigente",
    )),
    # La 0022 crea solo un índice. Un índice no se declara en general —es un
    # detalle de rendimiento—, pero sí cuando es lo único que crea la
    # migración: si no, nada permitiría ver si se aplicó (la lección de la
    # 0015).
    ("0022_celular_clave_de_dedup.sql", ("persona_celular_idx",)),
    # ── R-MAIL ──
    ("0023_envio_correo.sql", ("envio_correo", "v_envio_correo_por_dia")),
    # ── R-ORG ── de qué carga viene cada persona, los datos del estudio y el
    # objetivo de composición de «todos los panelistas».
    ("0024_r_org_origen_y_ambitos.sql", (
        "persona_carga", "v_carga_resumen", "carga.fecha_estudio",
        "carga.publico_objetivo", "objetivo_composicion.ambito",
    )),
    # ── R-CS · consultas semánticas: ejecuciones y alcance completo ──
    ("0025_consulta_ejecucion.sql", (
        "consulta_ejecucion", "consulta_lote", "estado_consulta_ejecucion",
        "estado_lote_consulta", "v_consulta_progreso",
    )),
    # ── tipo de datos y modo de relevamiento de cada carga ──
    ("0026_carga_tipo_y_modo_de_origen.sql", (
        "carga.tipo_datos_origen", "carga.tipo_datos_origen_otro",
        "carga.modo_relevamiento", "carga.modo_relevamiento_otro",
    )),
    # ── R-TEM ── las temáticas incorporadas de cada carga ──
    # `carga_tematica` no se declara: la 0032 la reemplazó por
    # `encuesta_tematica` (ver `RETIRADOS`).
    ("0027_tematicas_de_la_carga.sql", (
        "tematica", "tematica.es_especial",
        "tematica_pregunta", "persona_tematica",
    )),
    # ── R-TEM.7 a R-TEM.11 ── la taxonomía de temáticas ──
    ("0028_taxonomia_de_tematicas.sql", (
        "area_tematica", "tematica.area_id", "taxonomia_cambio", "v_tematica",
    )),
    # ── R-ING.2 y R-ING.3 ── una sola ingesta activa por destino (un índice,
    # que se declara como el de la 0022) y los tiempos de la preparación.
    ("0029_una_ingesta_activa_por_destino.sql",
     ("ingesta_trabajo_uno_activo_por_destino", "ingesta_trabajo.preparacion")),
    # ── PEDIDO del celular, parte 3 ── borrar una carga, con su auditoría.
    ("0030_borrado_de_carga.sql", ("carga_borrado",)),
    # ── Clientes de cada carga y lista negra (D80). `f_persona_convocable()`
    # se reemplaza y no se declara (ya existía).
    # `carga_cliente` la reemplazó `encuesta_cliente` en la 0032 (ver
    # `RETIRADOS`); `v_persona_cliente` la rehízo, pero sigue existiendo.
    ("0031_clientes_y_lista_negra.sql", (
        "cliente", "v_persona_cliente", "lista_negra",
    )),
    # ── Encuestas y cargas unificadas (D81). Cambia datos: crea una
    # encuesta por carga y una carga por encuesta con respuestas.
    ("0032_encuestas_y_cargas_unificadas.sql", (
        "encuesta.tipo", "encuesta.publico_objetivo", "encuesta.descripcion",
        "participacion.convocado", "carga.encuesta_id", "carga.archivo_huella",
        "carga_ref_estudio_de_la_encuesta()", "encuesta_cliente",
        "encuesta_tematica", "tematica_pregunta.encuesta_id",
        "persona_tematica.encuesta_id", "encuesta_borrado",
    )),
    # ── PEDIDO encuestas sin convocatoria: de dónde viene cada encuesta.
    ("0033_origen_de_la_encuesta.sql", (
        "encuesta.origen", "encuesta_origen_por_defecto()",
    )),
    # ── La superficie de selección cualitativa de COLOQUIO (R5.9 a R5.13,
    # D84). Aditiva: no toca nada de la 0014 ni de la 0021.
    ("0034_superficie_seleccion_cuali.sql", (
        "v_atributo_catalogo", "atributos_de_personas()",
        "f_persona_convocable_filtrada()", "ficha_candidato()",
        "identificar_candidatos()",
    )),
    # ── Convocatoria desde la encuesta: estado, panelistas a mano y mensajes
    # (D85). Suma `mensaje` a los destinos de la vía diferida.
    ("0035_convocatoria_y_mensajes.sql", (
        "encuesta.url_alchemer", "encuesta_estado_cambio", "encuesta_mensaje",
        "envio",
    )),
    # ── Mensajes con Flow, canales en la carga, selección aleatoria y
    # audiencias en pasos (D87 a D90). Cambia datos: migra lo enviado por la
    # sección «WhatsApp Flow» a `envio`.
    ("0036_mensajes_canales_seleccion_y_audiencias.sql", (
        "encuesta_mensaje.boton", "encuesta_mensaje.flow_id",
        "carga_canal_registro", "consulta_ejecucion.seleccion",
        "consulta_ejecucion.semilla", "encuesta_audiencia_agregado",
    )),
    # ── Cargas provisorias, detener una ingesta y cargas incrementales (D92
    # a D94). Cambia datos: los vínculos posteriores a la primera carga de
    # cada encuesta pasan a `repetida`.
    ("0037_cancelar_carga_mixta_e_incrementales.sql", (
        "carga.provisoria", "encuesta.provisoria", "limpieza_provisoria",
    )),
    # ── Alchemer, consulta por participación y bandeja de WhatsApp (D96 a
    # D98). Cambia datos: completa la fecha de campo que falte y la vuelve
    # obligatoria.
    ("0038_alchemer_participacion_y_bandeja_whatsapp.sql", (
        "encuesta_fecha_completada", "encuesta.alchemer_id", "alchemer_cuestionario",
        "whatsapp_aviso", "whatsapp_entrante", "whatsapp_estado",
        "whatsapp_exportacion",
    )),
    ("0039_catalogo_y_enlaces_de_alchemer.sql", (
        "encuesta.alchemer_enlace_id", "alchemer_encuesta", "alchemer_sincronizacion",
        "alchemer_sincronizacion_pagina",
    )),
    ("0040_audiencia_en_una_sentencia.sql", (
        "encuesta_audiencia_agregado.huella", "audiencia_trabajo",
    )),
    ("0041_trabajos_trabados.sql", ("ingesta_intervencion",)),
    ("0042_seguimiento_de_mensajes.sql", (
        "envio.error_codigo", "envio_prueba", "celular_sin_whatsapp", "envio_exportacion",
    )),
    ("0043_segmento_de_la_ejecucion.sql", (
        "consulta_ejecucion.segmento_total", "consulta_ejecucion.segmento_vence_en",
        "consulta_segmento",
    )),
)

# Objetos que una migración creó y una posterior **retiró** (los tiró sin
# volver a crearlos). No se declaran en la que los creó: la base al día ya
# no los tiene, y declararlos daría esa migración por no aplicada.
RETIRADOS = {
    "boveda": {
        "carga_tematica": "0032_encuestas_y_cargas_unificadas.sql",
        "carga_cliente": "0032_encuestas_y_cargas_unificadas.sql",
    },
    "semantica": {},
}

MIGRACIONES_SEMANTICA = (
    ("0001_init.sql", ("cuestionario", "individuo", "pregunta", "respuesta")),
    ("0002_vista_procedencia.sql", ("v_respuesta_estudio",)),
    ("0003_hash_texto.sql", ("respuesta.hash_texto",)),
    ("0004_series.sql", (
        "serie", "serie_categoria", "serie_pregunta", "serie_mapeo",
        "pregunta.embedding_texto",
    )),
    # ── Fase 5 ──
    ("0005_fase5_prohibicion_pii.sql", (
        "campo_pii", "excepcion_pii", "prohibir_pii_en_ddl()",
    )),
    # Esta migración **cambia el tipo** de `respuesta.embedding` y
    # `pregunta.embedding_texto` de `vector(1024)` a `vector(512)`, y por eso
    # no las declara: las dos columnas existen desde antes, así que
    # preguntarle a la base «¿están?» diría que sí con la migración sin
    # aplicar. Lo detectable que sí crea es la vista, y ésa es la razón de
    # que exista (misma lección que la 0015 en la bóveda, D45).
    ("0006_embeddings_512.sql", (
        "v_dimension_embeddings",
    )),
    # ── Fase 8 ──
    ("0007_fase8_calidad_del_dato.sql", (
        "pregunta.texto_original", "pregunta.opciones_originales",
        "pregunta.normalizacion", "cuestionario.normalizacion", "reproceso",
    )),
    # ── R-VER.10 ──
    ("0008_captura_verificacion.sql", ("verificacion_captura",)),
    # R-CS — el backfill de `hash_texto` no es detectable; lo que sí lo es
    # son la vista de unidades y la tabla de veredictos.
    ("0009_unidades_de_evidencia.sql", ("v_unidad_evidencia", "veredicto_unidad")),
    # ── R-UE · un vector por texto distinto (D73) ──
    # La 0011 (quitar `respuesta.embedding`) no está acá: vive en
    # `db/semantica/posteriores/` y se aplica a mano, recién después de
    # verificar la 0010 en producción.
    ("0010_unidad_evidencia_vector.sql", (
        "unidad_evidencia", "respuesta.unidad_id", "borrar_unidades_huerfanas()",
        "respuesta_asegurar_unidad()",
    )),
    # ── R-EU.3 / R-EU.10 · qué carga escribió cada respuesta (D81) ──
    ("0012_respuesta_carga.sql", ("respuesta.carga_id",)),
    # ── R-HIS · el historial de cada respuesta por carga (D95). Cambia
    # datos: crea el historial de las respuestas vigentes.
    ("0013_historial_de_respuestas.sql", ("respuesta_carga",)),
)

STORES = {
    "boveda": MIGRACIONES_BOVEDA,
    "semantica": MIGRACIONES_SEMANTICA,
}

# Para qué se usa cada objeto, cuando no es evidente por el nombre. Sirve para
# que el aviso diga qué dejó de funcionar y no solo qué falta.
PARA_QUE = {
    "v_respuesta_estudio": "la procedencia de las respuestas en las consultas semánticas",
    "unidad_evidencia": "el vector de cada texto distinto; sin ella no hay recall ni ingesta (R-UE)",
    "respuesta.unidad_id": "a qué unidad de evidencia (y a qué vector) apunta cada respuesta",
    "borrar_unidades_huerfanas()": "que una baja se lleve el vector de un texto que solo esa persona dio",
    "respuesta_asegurar_unidad()": "que cada respuesta quede apuntando a la unidad de su texto",
    "respuesta.hash_texto": "saltear el re-embedding cuando una re-ingesta trae el mismo texto",
    "consulta_guardada": "guardar consultas para reutilizarlas",
    "envio_correo": "registrar y contar los correos que envía el sistema (R-MAIL)",
    "verificacion_captura": "el modo de depuración de la verificación (R-VER.10)",
    "usuario_auditoria": "la auditoría de la gestión de usuarios",
    "reidentificacion": "el registro de quién tradujo un id_persona a datos de contacto",
    "alta_en_revision": "las altas que quedan esperando decisión humana",
    "persona_borrada": "el rastro de las bajas ya atendidas",
    "objetivo_composicion": "el universo de referencia de la composición",
    # ── Fase 3 ──
    "umbral_fatiga": "los topes de convocatoria que usa el muestreo",
    "bono_puntos": "los bonos de puntos dirigidos a un segmento",
    "texto_consentimiento": "los textos de consentimiento versionados de la landing",
    "inscripcion": "las inscripciones públicas pendientes de aprobación",
    "persona.estado": "marcar a quien todavía no tiene base legal para ser convocado",
    "participacion.duracion_segundos": "detectar speeders",
    "participacion.calidad_detalle": "qué chequeo de calidad dio qué, y cuál no se pudo correr",
    "encuesta.umbral_speeder_segundos": "el umbral de speeder propio de ese estudio",
    "encuesta.puntos_participacion": "los puntos que otorga ese estudio",
    "panel.origen": "distinguir un panel armado a mano de uno creado desde una consulta",
    "participacion.origen": "distinguir a quien convocó el sistema de quien respondió en campo y se incorporó al ingestar",
    "carga": "incorporar individuos con sus respuestas sin meterlos en ningún panel",
    "atributo_demografico": "el catálogo de segmentadores con el que se filtra, se compone y se fijan cuotas",
    "atributo_categoria": "las categorías canónicas de cada segmentador",
    "persona_atributo": "el valor de cada persona para cada segmentador, canónico y crudo",
    "atributo_auditoria": "quién tocó el vocabulario de segmentación y cuándo",
    "v_atributo_persona": "el valor efectivo de cada atributo, con la precedencia del tramo etario",
    # ── Fase 4 ──
    "preferencia_canal": "por qué canal acepta cada persona que la contacten",
    "verificacion_contacto": "los códigos de un solo uso que endurecen la landing",
    "inscripcion.celular_verificado": "saber que el celular es de quien se inscribió",
    "inscripcion.canales": "los canales que el titular aceptó de primera mano",
    "encuesta.flow_id": "el Flow que configuró la sección «WhatsApp Flow» (deprecada desde D87; lo lee la migración 0036)",
    "participacion.envio_estado": "lo enviado por la sección «WhatsApp Flow» (deprecada desde D87; lo lee la migración 0036)",
    "encuesta_mensaje.boton": "los mensajes con botón de Flow (D87)",
    "carga_canal_registro": "registrar en bloque los canales aceptados de una carga, auditado (R-CAN)",
    "consulta_ejecucion.semilla": "rehacer y auditar una selección aleatoria (R-ALE)",
    "encuesta_audiencia_agregado": "reconstruir cómo se armó la audiencia de una encuesta (R-AU.2)",
    "persona_atributo.desde": "el historial de atributos: desde cuándo vale cada valor",
    "f_atributo_persona()": "resolver el valor de cada atributo a una fecha; es de lo que cuelgan la composición, las cuotas, el muestreo y los filtros",
    "serie": "declarar que preguntas de distintas olas son la misma medición",
    "serie_mapeo": "llevar las opciones de cada pregunta a las categorías comunes de la serie",
    "pregunta.embedding_texto": "sugerir preguntas candidatas de otras olas por similitud",
    "serie_auditoria": "quién tocó una serie y cuándo; la serie vive del lado semántico, el nombre de quien la editó nunca",
    "peso_optimizador": "cuánto pesa la fatiga frente a la cuota al optimizar una muestra",
    # ── Fase 5 ──
    "finalidad_consentimiento": "el catálogo de finalidades; sin él no se puede otorgar ninguna",
    "v_texto_consentimiento_activo": "qué versión del texto hay que mostrar hoy para cada finalidad",
    "consentimiento.ref_estudio": "consentir para *este* estudio y no para todos",
    "sistema_consumidor": "quién consume la bóveda; sin esta tabla la cascada de baja no sabe a quién avisarle",
    "reidentificacion.sistema": "de qué sistema vino cada reidentificación, derivado de la conexión",
    "f_persona_convocable()": "el gate de consentimiento hecho valer en la base; es lo que hace que un segundo consumidor no pueda salteárselo",
    "v_persona_convocable": "la única superficie desde la que un consumidor externo ve personas",
    "persona_celular_idx": "el dedup por celular busca en cada alta; sin el índice, un alta por archivo recorre `persona` entera por cada fila",
    # ── Fase 8 ──
    "pregunta.texto_original": "conservar el texto del archivo junto al editado, para volver y auditar",
    "pregunta.normalizacion": "las decisiones de normalización con las que se embebió cada pregunta",
    "cuestionario.normalizacion": "la configuración de normalización de la carga (valores de no respuesta)",
    "reproceso": "el registro de qué se cambió de un estudio ya ingestado, y cuándo",
    "v_persona_finalidad_vigente": "qué finalidad tiene vigente cada persona y para qué estudio; es el gate de las finalidades de ámbito estudio",
    "f_persona_finalidad_vigente()": "el gate por consentimiento detrás de `v_persona_finalidad_vigente`",
    "v_fatiga_panelista": "los hechos de fatiga (cuántas convocatorias, cuándo la última); el umbral lo pone cada consumidor",
    "contacto_para_convocatoria()": "el único camino a un dato de contacto: un canal, con gate y auditado en la misma transacción",
    "sistema_de_la_conexion()": "de qué sistema es esta conexión; el llamador no lo declara",
    "borrado_pendiente": "las bajas que cada consumidor todavía no confirmó haber ejecutado",
    "v_borrados_sin_confirmar": "las bajas que llevan demasiado sin confirmar",
    "campo_pii": "la lista de nombres de columna prohibidos del lado semántico, que es la fuente de `pii.CAMPOS_PII`",
    "prohibir_pii_en_ddl()": "la regla dura #1 hecha valer por la base: sin esta función un `alter table` puede meter PII del lado semántico y nadie se entera",
    "accion_usuario": "las acciones de gestión de usuarios que se auditan; sin ella no se puede registrar que alguien pidió el enlace de acceso de otra persona",
    "v_usuario_auditoria": "la auditoría de usuarios con la etiqueta de cada acción resuelta",
    "convocatoria_externa": "a quién convocó cada consumidor en su propio sistema; sin ella la bóveda le niega el contacto porque no ve esa convocatoria",
    "declarar_convocatoria()": "la única escritura de un consumidor externo: declarar a quién convocó, con el gate de consentimiento reaplicado",
    "purgar_convocatorias_externas()": "borra las declaraciones vencidas hace más de 30 días; vencida no habilita nada y guardarla sería retención sin finalidad",
    "atributo_demografico.editable_por_panelista": "qué puede cambiar el panelista de sí mismo desde el portal; sin esta columna el portal no sabría qué mostrar",
    "cuenta_panelista": "qué persona es cada cuenta del portal; es de donde sale el `id_persona` de la sesión, que nunca viene del pedido",
    "acceso_portal": "los enlaces de acceso emitidos y los intentos; sin ella no hay límite de tasa ni enlace de un solo uso",
    "v_canje_panelista": "el canje como lo ve quien lo pidió, con el estado en palabras",
    "acceso_portal.motivo": "para qué se emitió cada fila; sin ella, adivinar una contraseña consumiría los pedidos de recuperación de la víctima",
    "motivo_acceso_portal": "el catálogo de motivos de acceso al portal, que separa los enlaces emitidos de los intentos fallidos",
    "acceso_portal.emitido_por": "qué responsable disparó el envío del enlace; es la auditoría que pide R6.1.a",
    "acceso_portal.emitido_por_email": "el correo de ese responsable, para que el rastro se lea sin tener que resolver un uid",
    "v_acceso_portal": "los pedidos de acceso al portal con su motivo resuelto: qué enlaces siguen sirviendo y qué intentos fallaron",
    "v_dimension_embeddings": "en cuántas dimensiones está cada columna vectorial; es con lo que se comprueba que el proveedor y la base estén de acuerdo antes de pagar un embedding",
    "ingesta_trabajo": "la carga que se procesa en diferido, con el mapeo congelado; sin ella la ingesta vuelve a correr adentro de una request y corta por timeout",
    "ingesta_lote": "cada pedazo de una carga con su rebanada de filas; es lo que permite reintentar uno solo en vez de rehacer todo",
    "v_ingesta_progreso": "el avance de cada carga contado sobre sus lotes; es lo que lee la pantalla para mostrar progreso",
    # ── Fase 7 ──
    "motivo_reidentificacion": "qué significa cada motivo del registro de reidentificación, consultable desde la base y no solo desde el código",
    "v_reidentificacion": "el registro de reidentificación con la etiqueta de su motivo, marcando los que no están catalogados en vez de esconderlos",
    "purgar_ingestas_terminadas()": "libera las filas guardadas de las cargas viejas; sin ella el espacio temporal de las cargas grandes no se recupera nunca",
    "estado_ingesta": "los estados de un trabajo de ingesta, con su etiqueta, para que la pantalla no repita el diccionario",
    "estado_lote_ingesta": "los estados de un lote de ingesta, con su etiqueta",
    # ── R-TEM ──
    "tematica": "el vocabulario compartido de temáticas con que se describe de qué trata cada carga",
    "encuesta_tematica": "qué temáticas cubre cada estudio y si las propuso Claude o las agregó el analista",
    "tematica.es_especial": "marcar las temáticas de categoría especial, que no salen como columna ni en exportaciones y se consultan con permiso",
    "tematica_pregunta": "qué preguntas sustentan cada temática en cada carga; sin ella ningún panelista puede tener la temática",
    "persona_tematica": "sobre qué temáticas respondió cada panelista, para filtrar, contar en la composición y mostrar en la ficha",
    # ── R-TEM.7 a R-TEM.11 ──
    "area_tematica": "las áreas que agrupan las temáticas; sin ella el filtro es una lista plana",
    "tematica.area_id": "en qué área está cada temática",
    "taxonomia_cambio": "el registro de lo que se cambió en la taxonomía, quién y cuándo",
    "ingesta_trabajo_uno_activo_por_destino": "la guarda contra el doble envío: sin ella un segundo clic en «Ingestar» encola otra ingesta de la misma carga y se procesa todo dos veces",
    "cliente": "los clientes para los que se hicieron los estudios; sin ella no hay filtro por cliente",
    "encuesta_cliente": "qué clientes tiene cada estudio",
    "encuesta_borrado": "la auditoría de los estudios borrados",
    "carga.encuesta_id": "a qué encuesta pertenece cada carga; sin ella no hay ingesta (R-EU.1)",
    "respuesta.carga_id": "qué carga escribió cada respuesta; sin ella no se puede borrar una carga (R-EU.10)",
    "lista_negra": "quién está en la lista negra y su historia; sin ella no se excluye a nadie de las convocatorias",
    "carga_borrado": "el registro de cada borrado de una carga (quién, cuándo, cuántos) y lo que permite reanudar uno cortado",
    "ingesta_trabajo.preparacion": "cuánto tardó cada parte del pedido de ingesta; sin ella no hay cómo saber qué parte de la preparación crece con la base",
    "v_tematica": "la marca especial efectiva de cada temática (la propia o la de su área); sin ella una temática de un área especial saldría como columna",
}


def _presentes(conn):
    """Tablas, vistas, índices y columnas que existen hoy en `public`.

    Los índices entran por la 0022, que no crea otra cosa: se declara uno
    solo cuando es lo único visible de una migración."""
    # El import va acá adentro a propósito: la lista de migraciones de más
    # arriba es la fuente de verdad de qué tiene que existir, y se consulta
    # desde herramientas que no abren ninguna conexión (`verificar_esquema.py
    # --sql`, y las pruebas que comparan la lista contra los `.sql`). Con el
    # import arriba, esas herramientas exigirían tener psycopg instalado para
    # no conectarse a nada.
    from . import db

    # Se consulta pg_catalog y no information_schema, que es lo natural, por
    # un motivo que cuesta caro: information_schema filtra por privilegios. Un
    # usuario que se conectó a la base correcta pero sin permisos sobre las
    # tablas no ve ninguna fila, y este módulo concluiría que el esquema está
    # vacío —o sea, que faltan todas las migraciones—. La consecuencia no es
    # un mensaje molesto: es un informe que manda a re-correr migraciones
    # sobre una base que ya las tiene. pg_catalog no filtra: dice qué existe,
    # que es exactamente la pregunta.
    filas = db.todas(
        conn,
        """
        select c.relname as table_name, a.attname as column_name
          from pg_catalog.pg_class c
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
          join pg_catalog.pg_attribute a on a.attrelid = c.oid
         where n.nspname = 'public'
           and c.relkind in ('r', 'v', 'm', 'p', 'f', 'i')
           and a.attnum > 0
           and not a.attisdropped
        """,
    )
    relaciones = {f["table_name"].lower() for f in filas}
    columnas = {f'{f["table_name"].lower()}.{f["column_name"].lower()}' for f in filas}

    # Las funciones se declaran con `()` al final. Desde R4.1.a hay lógica de
    # esquema que vive en una función y no en una vista, y una migración que
    # se diera por aplicada porque están las columnas dejaría sin detectar
    # justo la parte de la que cuelga todo lo que segmenta.
    for fila in db.todas(
        conn,
        """
        select p.proname as nombre
          from pg_catalog.pg_proc p
          join pg_catalog.pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
        """,
    ):
        relaciones.add(f'{fila["nombre"].lower()}()')
    return relaciones, columnas


def verificar(conn, migraciones):
    """Compara el esquema con lo que el código espera.

    Devuelve `{completo, faltantes, migraciones}`. `faltantes` lista un
    elemento por objeto ausente, con la migración que lo crea; `migraciones`
    resume el estado de cada archivo, que es la unidad en la que se actúa (se
    aplica una migración entera, no un objeto suelto).
    """
    relaciones, columnas = _presentes(conn)

    faltantes, resumen = [], []
    for archivo, objetos in migraciones:
        ausentes = [
            objeto for objeto in objetos
            if objeto not in (columnas if "." in objeto else relaciones)
        ]
        resumen.append({
            "migracion": archivo,
            "aplicada": not ausentes,
            "objetos": list(objetos),
            "faltantes": ausentes,
        })
        for objeto in ausentes:
            faltantes.append({
                "objeto": objeto,
                "tipo": "columna" if "." in objeto else "relación",
                "migracion": archivo,
                "para_que": PARA_QUE.get(objeto),
            })

    return {
        "completo": not faltantes,
        "faltantes": faltantes,
        "migraciones": resumen,
    }


# ── La dimensión de los embeddings ──────────────────────────────────

def dimension_de_la_columna(conn_semantica, columna="unidad_evidencia.embedding"):
    """En cuántas dimensiones está esa columna vectorial, o `None`.

    `None` cuando la vista no existe todavía —la migración `0006` no se
    aplicó—, que es un caso distinto de «no coinciden» y por eso no se
    confunde con cero.

    Lo que se atrapa es **solo** que la relación no exista, y no cualquier
    excepción. Un `except Exception` acá sería un desastre silencioso: este
    valor alimenta una guarda, así que tragarse un error de verdad no dejaría
    un diagnóstico incompleto —dejaría la guarda apagada, que es peor que no
    tenerla, porque nadie se enteraría—.
    """
    # El import va acá adentro por lo mismo que en `_presentes`: este módulo
    # se consulta desde herramientas que no abren ninguna conexión.
    import psycopg

    from . import db

    try:
        # Un `savepoint` y no la transacción entera. La diferencia importa:
        # la ingesta llama a esto **en el medio** de su transacción, con los
        # individuos ya creados, y un `rollback()` acá se los llevaría
        # puestos sin que nadie lo note.
        with conn_semantica.transaction():
            fila = db.una(
                conn_semantica,
                "select dimension from v_dimension_embeddings where columna = %s",
                (columna,))
    except psycopg.errors.UndefinedTable:
        # La `0006` no está aplicada. Es un estado legítimo y lo reporta
        # `verificar()` por su lado, con el nombre de la migración.
        return None
    return fila["dimension"] if fila else None


def desajuste_de_dimension(conn_semantica, dims_proveedor,
                           columna="unidad_evidencia.embedding"):
    """El mensaje a mostrar si el proveedor y la base no están de acuerdo.

    Devuelve `None` cuando está todo bien o cuando no se puede saber.

    Existe por un modo de falla caro: si `EMBEDDINGS_DIMS` dice 1024 y la
    columna es `vector(512)`, cada ingesta falla **al insertar**, es decir
    después de haber mandado el lote entero a embeber y haberlo pagado. Con
    200.000 respuestas eso es una factura por nada. Comprobarlo antes cuesta
    una consulta.
    """
    de_la_base = dimension_de_la_columna(conn_semantica, columna)
    if de_la_base is None or not dims_proveedor or de_la_base == dims_proveedor:
        return None
    return (
        f"El proveedor de embeddings está configurado en {dims_proveedor} "
        f"dimensiones y `{columna}` es vector({de_la_base}). Con esa "
        f"diferencia, embeber sale caro y después el insert falla igual. "
        f"Alineá `EMBEDDINGS_DIMS` con la columna, o aplicá la migración que "
        f"cambia la columna."
    )


def revisar_stores(conn_boveda, conn_semantica, dims_proveedor=None):
    """El estado de los dos stores, con las instrucciones para arreglarlo."""
    salida = {
        "boveda": verificar(conn_boveda, MIGRACIONES_BOVEDA),
        "semantica": verificar(conn_semantica, MIGRACIONES_SEMANTICA),
    }
    salida["completo"] = all(s["completo"] for s in salida.values() if isinstance(s, dict))
    # La dimensión no es una migración que falte, así que no entra en
    # `completo`: es una desalineación entre el código y la base que se
    # informa aparte, con su propio texto.
    salida["embeddings"] = {
        "dimension_del_proveedor": dims_proveedor,
        "dimension_de_la_columna": dimension_de_la_columna(conn_semantica),
        "desajuste": desajuste_de_dimension(conn_semantica, dims_proveedor),
    }
    salida["como_aplicar"] = [
        f"psql -h 127.0.0.1 -p {puerto} -U app_paneles -d paneles_{store} "
        f"-v ON_ERROR_STOP=1 -f db/{store}/{m['migracion']}"
        for store, puerto in (("boveda", 5432), ("semantica", 5433))
        for m in salida[store]["migraciones"] if not m["aplicada"]
    ]
    return salida


# ── Traducción del error de Postgres ────────────────────────────────

_RE_RELACION = re.compile(r'relation "([a-z0-9_]+)" does not exist', re.I)
_RE_COLUMNA = re.compile(r'column "?([a-z0-9_.]+)"? does not exist', re.I)


def _buscar(objeto):
    """En qué migración se crea un objeto. `(store, archivo, declarado)` o None.

    Postgres nombra la columna que falta con el alias de la consulta
    («column r.hash_texto does not exist»), así que para las columnas se
    compara por el nombre suelto y no por `tabla.columna`.
    """
    suelto = objeto.rsplit(".", 1)[-1]
    for store, migraciones in STORES.items():
        for archivo, objetos in migraciones:
            for declarado in objetos:
                if declarado == objeto:
                    return store, archivo, declarado
                if "." in declarado and declarado.rsplit(".", 1)[-1] == suelto:
                    return store, archivo, declarado
    return None


def explicar_error(error):
    """Si el error es «no existe tal cosa» y esa cosa la crea una migración,
    devuelve una explicación accionable. Si no, None.

    Solo se nombra el objeto y el archivo de la migración: nada de lo que
    devuelve puede contener datos de una persona, que es la razón por la que el
    resto de los errores no se le muestran al cliente.
    """
    texto = str(error)
    encontrado = _RE_RELACION.search(texto) or _RE_COLUMNA.search(texto)
    if not encontrado:
        return None

    objeto = encontrado.group(1).lower()
    ubicacion = _buscar(objeto)
    if not ubicacion:
        return None

    store, archivo, declarado = ubicacion
    para_que = PARA_QUE.get(declarado)
    detalle = f" —lo que habilita {para_que}—" if para_que else ""
    return (
        f"Falta aplicar la migración «{archivo}» en el store «{store}»: no "
        f"existe «{objeto}»{detalle}. La base quedó con una versión anterior "
        f"del esquema. Ver el manual de despliegue de la fase correspondiente, "
        f"o revisar el estado completo en Cumplimiento → Esquema."
    )
