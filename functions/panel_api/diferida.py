"""La ingesta deja de correr adentro de una request.

La ingesta funcionaba con unos cientos de respuestas y **no llega** con una
base real: 200.000 respuestas son ~1.560 llamadas al proveedor de embeddings
en serie, media hora larga solo de eso, y Cloud Run corta la request a los
300 segundos. La carga fallaba con un error genérico después de haber
procesado una parte, y no había forma de retomar.

Subir el timeout corre la pared de lugar —el máximo de una función de 2ª gen
son 60 minutos—. Lo que hace falta es que el trabajo deje de vivir en una
request.

── Cómo queda ──

1. **Confirmar encola.** La ruta resuelve el mapeo una vez, parte las filas
   en lotes, los guarda y encola una tarea por lote. Responde en segundos.
2. **Cada tarea procesa su lote** llamando a la ingesta de siempre con su
   rebanada de filas. No hay una segunda implementación de la ingesta.
3. **El último lote consolida** el resumen, que es el mismo que devolvía la
   vía sincrónica.

── Dos cosas que este módulo decide y conviene no deshacer ──

**La tarea llama a `encuestas.ingestar()` / `cargas.ingestar()`, las de
siempre.** No reimplementa nada. Eso tiene tres consecuencias que son el
motivo de la decisión: el gate de consentimiento se re-evalúa en cada lote
—quien retira `uso_semantico` a mitad de carga no entra en los que faltan—,
el guardrail de PII sigue corriendo, y la idempotencia que ya tenían los
upserts vale igual para un reintento.

**El plan se congela al confirmar y las tareas no lo reinterpretan.** Si cada
tarea volviera a resolver qué variables son demográficas, dos tareas de la
misma carga podrían usar mapeos distintos y el estudio quedaría con la mitad
de las respuestas teniendo una pregunta que la otra mitad no.
"""

import contextlib
import json
import os
import time

import psycopg

from . import db
from .errores import Conflicto, DatosInvalidos, IngestaEnCurso, NoEncontrado

# ── Parámetros ───────────────────────────────────────────────────────

# Cuántas filas del archivo entran en un lote. Con el patrón de memoria
# arreglado (R-ASYNC.2.b) el tamaño dejó de ser una condición de
# supervivencia y pasó a ser lo que es: cuánto trabajo se rehace cuando un
# lote falla. 2.000 deja cada tarea muy por debajo del techo de tiempo y
# pierde poco en un reintento.
FILAS_POR_LOTE = int(os.environ.get("INGESTA_FILAS_POR_LOTE", "2000"))

# Estados del trabajo y del lote. Espejan el catálogo de la `0019`; hay una
# prueba que falla si divergen.
ENCOLADA = "encolada"
PROCESANDO = "procesando"
TERMINADA = "terminada"
TERMINADA_CON_ERRORES = "terminada_con_errores"
FALLIDA = "fallida"
# D92 · R-CAN-C.4 — alguien la detuvo. No es activa: no bloquea una ingesta
# nueva del mismo destino (el índice de la 0029 mira solo encolada y
# procesando).
DETENIDA = "detenida"

LOTE_PENDIENTE = "pendiente"
LOTE_PROCESANDO = "procesando"
LOTE_OK = "ok"
LOTE_FALLIDO = "fallido"
# D92 — un lote pendiente de una ingesta detenida. No se procesa; reanudar lo
# vuelve a encolar.
LOTE_CANCELADO = "cancelado"

# D85 — `mensaje`: un envío de un mensaje de una encuesta corre en lotes como
# una ingesta, y el índice de la 0029 (un trabajo activo por destino) es lo
# que impide lanzar dos veces el mismo mensaje a la vez.
DESTINOS = ("encuesta", "carga", "mensaje")

# D101 · R-ENV.2 — un trabajo activo sin progreso por más de este plazo está
# **trabado**: un lote que nadie tomó (la tarea no pudo ni conectarse a la
# base) o que quedó a mitad (la función murió). Más que el tiempo máximo de
# una tarea (30 min), para que un lote que de verdad está trabajando no se vea
# trabado. Se reanuda o se cierra a mano (`reanudar_trabado`,
# `cerrar_trabado`), y queda registrado.
TRABADO_MINUTOS = 35
ACCION_REANUDAR = "reanudar"
ACCION_CERRAR = "cerrar"


def minutos_para_trabado():
    try:
        return max(1, int(os.environ.get("TRABAJO_TRABADO_MINUTOS") or TRABADO_MINUTOS))
    except ValueError:
        return TRABADO_MINUTOS


class ErrorDeDatos(DatosInvalidos):
    """Un fallo que reintentar no arregla.

    Existe para que el procesador pueda decirle a Cloud Tasks «no insistas».
    Reintentar cinco veces un lote que falla por una fila mal formada gasta
    tiempo y embeddings en algo que va a fallar igual; el reintento sirve
    para lo transitorio.
    """


# ── El encolador, detrás de una interfaz ─────────────────────────────

class Encolador:
    """Lo que hace falta de Cloud Tasks, y nada más.

    Misma forma que el `Padron` de R2.12 y las `Credenciales` de R6.1.a, y
    por el mismo motivo: las reglas que importan —cómo se parte, qué pasa
    cuando un lote falla, cuándo se consolida— se tienen que poder probar
    contra Postgres de verdad sin desplegar una cola.
    """

    def encolar(self, trabajo_id, indice, intento=0):
        raise NotImplementedError


class EncoladorCloudTasks(Encolador):
    """La cola de verdad.

    La tarea es un `POST` HTTP a la función `procesaringesta`, autenticado
    con un token OIDC de la cuenta de servicio: la función es privada y no la
    puede invocar cualquiera que conozca la URL.

    El default de `TAREAS_COLA` es ese mismo nombre porque **la cola la crea
    el CLI con el id de la función**, y un Queue ID no admite guiones bajos.
    Si alguna vez se renombra la función, esta constante va atrás.
    """

    def __init__(self, proyecto=None, region=None, cola=None, url=None,
                 cuenta=None, cliente=None, prefijo="ingesta", tipo=None):
        self.proyecto = proyecto or os.environ.get("GCLOUD_PROJECT") or \
            os.environ.get("GOOGLE_CLOUD_PROJECT", "")
        self.region = region or os.environ.get("TAREAS_REGION", "southamerica-east1")
        self.cola = cola or os.environ.get("TAREAS_COLA", "procesaringesta")
        self.url = url or os.environ.get("TAREAS_URL", "")
        self.cuenta = cuenta or os.environ.get("TAREAS_CUENTA", "")
        self._cliente = cliente
        # R-CS — la ejecución completa de consultas usa esta misma clase con
        # su propia cola y su propio prefijo de nombre de tarea.
        self.prefijo = prefijo
        # D99 — otra clase de tarea por la misma cola (la sincronización del
        # catálogo de Alchemer): `procesaringesta` despacha por `tipo`.
        self.tipo = tipo

    @property
    def cliente(self):
        if self._cliente is None:
            from google.cloud import tasks_v2

            self._cliente = tasks_v2.CloudTasksClient()
        return self._cliente

    def encolar(self, trabajo_id, indice, intento=0):
        if not self.url:
            raise DatosInvalidos(
                "Falta `TAREAS_URL`: sin la dirección de la función que "
                "procesa los lotes no se puede encolar nada, y la carga "
                "quedaría guardada sin que la tome nadie.")
        datos = {"trabajo_id": trabajo_id, "indice": indice}
        if self.tipo:
            datos["tipo"] = self.tipo
        cuerpo = json.dumps({"data": datos}).encode()
        tarea = {
            "http_request": {
                "http_method": "POST",
                "url": self.url,
                "headers": {"Content-Type": "application/json"},
                "body": cuerpo,
                "oidc_token": {"service_account_email": self.cuenta,
                               "audience": self.url},
            },
            # El nombre hace la tarea única: encolar dos veces el mismo lote
            # por una confirmación repetida no duplica el trabajo, Cloud
            # Tasks rechaza el segundo.
            #
            # **Con el intento adentro**, y eso no es un detalle: Cloud Tasks
            # recuerda los nombres usados por un rato largo después de que la
            # tarea termina, así que sin el sufijo un reintento manual del
            # mismo lote sería rechazado por duplicado y el botón de la
            # pantalla no haría nada. Que la deduplicación funcione para la
            # confirmación repetida y no para el reintento es exactamente lo
            # que se quiere.
            "name": self.cliente.task_path(
                self.proyecto, self.region, self.cola,
                f"{self.prefijo}-{trabajo_id}-{indice}-{intento}"),
        }
        padre = self.cliente.queue_path(self.proyecto, self.region, self.cola)
        return self.cliente.create_task(request={"parent": padre, "task": tarea})


class EncoladorEnMemoria(Encolador):
    """Anota qué se encoló. Para las pruebas y el emulador."""

    def __init__(self):
        self.encoladas = []

    def encolar(self, trabajo_id, indice, intento=0):
        self.encoladas.append((trabajo_id, indice))
        return {"trabajo_id": trabajo_id, "indice": indice, "intento": intento}


def crear_encolador(cfg=None):
    if (os.environ.get("ENCOLADOR_TAREAS") or "").lower() in ("memoria", "test"):
        return EncoladorEnMemoria()
    return EncoladorCloudTasks()


# ── R-ASYNC.1 · Confirmar encola ─────────────────────────────────────

# ── R-ING.2 · Una sola ingesta en curso por destino ─────────────────

# Estados en los que un trabajo bloquea a otro del mismo destino. Espeja el
# `where` del índice único de la `0029`, que es la guarda de verdad.
ACTIVOS = (ENCOLADA, PROCESANDO)
INDICE_UNO_ACTIVO = "ingesta_trabajo_uno_activo_por_destino"


def trabajo_activo(conn, destino_tipo, destino_id):
    """El trabajo encolado o procesando de ese destino, o None."""
    return db.una(
        conn,
        """select id as trabajo_id, estado, creado_en
             from ingesta_trabajo
            where destino_tipo = %s and destino_id = %s
              and estado = any(%s)
            order by creado_en desc limit 1""",
        (destino_tipo, destino_id, list(ACTIVOS)))


def _en_curso(destino_tipo, destino_id, trabajo):
    if destino_tipo == "mensaje":
        texto = ("Ya hay un envío de este mensaje en curso. Se muestra su avance: "
                 "cuando termine se puede lanzar otro.")
    else:
        que = "esta carga" if destino_tipo == "carga" else "esta encuesta"
        texto = (f"Ya hay una ingesta de {que} en curso. Se muestra su avance: "
                 f"cuando termine se puede cargar otra.")
    return IngestaEnCurso(
        texto,
        {"trabajo_id": trabajo["trabajo_id"] if trabajo else None,
         "estado": trabajo["estado"] if trabajo else None,
         "destino": {"tipo": destino_tipo, "id": destino_id}})


def exigir_sin_trabajo_activo(conn, destino_tipo, destino_id):
    """Rechaza temprano —antes de leer el archivo o de crear individuos— un
    pedido para un destino que ya tiene un trabajo en curso.

    Es una cortesía, no la guarda: entre este `select` y el `insert` de
    `encolar` puede entrar otro pedido. La garantía es el índice único de
    la `0029`, que `encolar` traduce al mismo error.
    """
    trabajo = trabajo_activo(conn, destino_tipo, destino_id)
    if trabajo:
        raise _en_curso(destino_tipo, destino_id, trabajo)


# ── R-ING.3 · Cuánto tarda cada parte de la preparación ──────────────

# A partir de cuánto la preparación se avisa en el log. La API corta a los
# 300 s (`timeout_sec` de `api` en `main.py`); a 120 s todavía hay margen,
# pero ya es la carga que conviene mirar. Medido en local (D77): todo es
# despreciable salvo `crear_individuos`, que crece con las filas.
AVISO_PREPARACION_MS = 120_000


class Cronometro:
    """Mide las partes del pedido que crea un trabajo.

    Confirmar debería responder en segundos —el trabajo pesado es de los
    lotes—. Si no, alguna parte sigue siendo sincrónica y crece con la base,
    y esto dice cuál. Los tiempos van al log (`[ingesta]`, solo números) y
    a `ingesta_trabajo.preparacion`.
    """

    def __init__(self):
        self._inicio = time.monotonic()
        self.partes = {}

    @contextlib.contextmanager
    def parte(self, nombre):
        desde = time.monotonic()
        try:
            yield
        finally:
            self.partes[nombre] = self.partes.get(nombre, 0) + round(
                (time.monotonic() - desde) * 1000)

    def resumen(self):
        return {**self.partes,
                "total": round((time.monotonic() - self._inicio) * 1000)}


def _lotes_de(filas, tamano):
    for inicio in range(0, len(filas), tamano):
        yield filas[inicio : inicio + tamano]


def encolar(conn, destino_tipo, destino_id, plan, filas, actor=None,
            tamano_lote=None, encolador=None, cronometro=None,
            confirmar_carga=None):
    """Persiste el trabajo, lo parte en lotes y los encola. No procesa nada.

    `plan` es el mapeo ya resuelto: preguntas, demográficas, `columna_id`,
    `origen`, tipo de identificador y lo que cada destino necesite. Se guarda
    tal cual y las tareas lo usan sin reinterpretarlo.

    R-ING.2 — si el destino ya tiene un trabajo encolado o procesando,
    levanta `IngestaEnCurso` con el `trabajo_id` del que existe. Lo decide
    el índice único de la `0029`, así que vale también para dos pedidos que
    llegan a la vez.

    R-ING.3 — `cronometro` trae lo que la ruta ya midió; acá se suman
    guardar el plan, persistir los lotes y encolar.

    D92 · R-CAN-C.1 — `confirmar_carga` es la carga provisoria que esta
    ingesta confirma: ella y su encuesta automática dejan de ser provisorias
    **en la misma transacción** que crea el trabajo. Si el índice rechaza el
    trabajo, siguen provisorias.
    """
    cronometro = cronometro or Cronometro()
    if destino_tipo not in DESTINOS:
        raise DatosInvalidos(f"Destino de ingesta desconocido: {destino_tipo!r}.",
                             {"destinos": list(DESTINOS)})
    filas = list(filas or [])
    if not filas:
        raise DatosInvalidos("El archivo no tenía filas para ingestar.")

    tamano = int(tamano_lote or FILAS_POR_LOTE)
    if tamano < 1:
        raise DatosInvalidos("El tamaño de lote tiene que ser al menos 1.")
    lotes = list(_lotes_de(filas, tamano))

    with cronometro.parte("guardar_plan"):
        # En un savepoint de la transacción en curso: si el índice lo
        # rechaza, lo que la ruta ya hizo no se pierde por eso. Y no en
        # `conn.transaction()`, que sin una transacción abierta haría commit
        # del trabajo solo, antes que sus lotes: un trabajo sin lotes
        # quedaría «encolado» bloqueando el destino.
        db.ejecutar(conn, "savepoint antes_del_trabajo")
        try:
            trabajo = db.una(
                conn,
                """insert into ingesta_trabajo
                          (destino_tipo, destino_id, plan, estado, lotes_total,
                           filas_total, creado_por)
                   values (%s, %s, %s::jsonb, %s, %s, %s, %s)
                returning id""",
                (destino_tipo, destino_id, json.dumps(plan, default=str),
                 ENCOLADA, len(lotes), len(filas),
                 getattr(actor, "uid", None)))
        except psycopg.errors.UniqueViolation as error:
            db.ejecutar(conn, "rollback to savepoint antes_del_trabajo")
            if getattr(error.diag, "constraint_name", None) != INDICE_UNO_ACTIVO:
                raise
            raise _en_curso(destino_tipo, destino_id,
                            trabajo_activo(conn, destino_tipo, destino_id)) from None
        if confirmar_carga is not None:
            from . import cargas

            cargas.confirmar_provisoria(conn, confirmar_carga)
    trabajo_id = trabajo["id"]

    with cronometro.parte("persistir_lotes"):
        for indice, lote in enumerate(lotes):
            db.ejecutar(
                conn,
                """insert into ingesta_lote (trabajo_id, indice, filas, filas_total)
                   values (%s, %s, %s::jsonb, %s)""",
                (trabajo_id, indice, json.dumps(lote, default=str), len(lote)))

        # El commit va **antes** de encolar, y el orden importa: una tarea que
        # arranca antes de que su lote esté guardado no encuentra nada y falla.
        # Al revés —guardado y sin encolar— el trabajo queda esperando, que es
        # recuperable con el reintento manual.
        conn.commit()

    encolador = encolador or crear_encolador()
    encoladas, sin_encolar = 0, []
    with cronometro.parte("encolar"):
        for indice in range(len(lotes)):
            try:
                encolador.encolar(trabajo_id, indice)
                encoladas += 1
            except Exception as error:  # noqa: BLE001
                sin_encolar.append({"indice": indice, "error": str(error)})

    _registrar_preparacion(conn, trabajo_id, destino_tipo, destino_id,
                           len(filas), len(lotes), cronometro.resumen())

    salida = estado(conn, trabajo_id)
    salida["encoladas"] = encoladas
    if sin_encolar:
        # No se oculta: un lote sin encolar no lo va a tomar nadie, y la
        # carga se quedaría «procesando» para siempre sin que nada falle.
        salida["sin_encolar"] = sin_encolar
        salida["aviso"] = (
            f"{len(sin_encolar)} lote(s) no se pudieron encolar. La carga "
            f"quedó guardada: se los puede reintentar desde la pantalla.")
    return salida


def _registrar_preparacion(conn, trabajo_id, destino_tipo, destino_id,
                           filas, lotes, tiempos):
    """Deja los tiempos en el trabajo y en el log. Solo números: ni filas,
    ni nombres de variables, ni nada que diga de quién son los datos."""
    db.ejecutar(conn,
                "update ingesta_trabajo set preparacion = %s::jsonb where id = %s",
                (json.dumps(tiempos), trabajo_id))
    conn.commit()
    partes = " ".join(f"{nombre}={ms}ms" for nombre, ms in tiempos.items())
    print(f"[ingesta] preparación trabajo={trabajo_id} "
          f"destino={destino_tipo}:{destino_id} filas={filas} lotes={lotes} "
          f"{partes}", flush=True)
    if tiempos.get("total", 0) >= AVISO_PREPARACION_MS:
        mayor = max((n for n in tiempos if n != "total"), key=tiempos.get)
        print(f"[ingesta] aviso: la preparación del trabajo {trabajo_id} tardó "
              f"{tiempos['total'] // 1000} s ({mayor} = {tiempos[mayor] // 1000} s) "
              f"y la API corta a los 300 s", flush=True)


# ── R-ASYNC.3 · Estado y progreso ────────────────────────────────────

def _fila_de_progreso(conn, trabajo_id):
    fila = db.una(
        conn, "select * from v_ingesta_progreso where trabajo_id = %s",
        (trabajo_id,))
    if not fila:
        raise NoEncontrado(f"No existe el trabajo de ingesta {trabajo_id}.")
    return fila


def estado(conn, trabajo_id, con_lotes=False):
    """El avance de una carga. Sale de la base, así que sobrevive a un
    refresco del navegador y a que la pestaña se cierre."""
    fila = _fila_de_progreso(conn, trabajo_id)
    hechos = fila["lotes_ok"] + fila["lotes_fallidos"]
    salida = {
        "trabajo_id": fila["trabajo_id"],
        "destino": {"tipo": fila["destino_tipo"], "id": fila["destino_id"]},
        "estado": fila["estado"],
        "estado_etiqueta": fila["estado_etiqueta"],
        "terminal": fila["terminal"],
        "lotes_total": fila["lotes_total"],
        "lotes_ok": fila["lotes_ok"],
        "lotes_fallidos": fila["lotes_fallidos"],
        "lotes_en_curso": fila["lotes_en_curso"],
        "lotes_pendientes": fila["lotes_pendientes"],
        # D92 — los que una detención dejó sin procesar.
        "lotes_cancelados": fila["lotes_cancelados"],
        "filas_total": fila["filas_total"],
        "filas_procesadas": int(fila["filas_procesadas"]),
        "creado_en": fila["creado_en"].isoformat(),
        "terminado_en": (fila["terminado_en"].isoformat()
                         if fila["terminado_en"] else None),
        "segundos_transcurridos": fila["segundos_transcurridos"],
    }
    salida["porcentaje"] = (
        round(100 * hechos / fila["lotes_total"]) if fila["lotes_total"] else 0)
    # Lo que falta, estimado sobre lo que llevó hasta ahora. Es una regla de
    # tres y se informa como tal: con lotes de tamaño parejo no se equivoca
    # mucho, y vale más que una pantalla sin ninguna referencia.
    if hechos and not fila["terminal"]:
        por_lote = fila["segundos_transcurridos"] / hechos
        salida["segundos_restantes"] = int(por_lote * (fila["lotes_total"] - hechos))

    resumen = db.una(
        conn,
        "select resumen, preparacion, plan->>'operacion' as operacion, "
        "       coalesce((plan->>'sin_clave_de_dedup')::boolean, false) "
        "         as sin_clave_de_dedup, "
        "       plan->'reconocimiento' as reconocimiento "
        "  from ingesta_trabajo where id = %s",
        (trabajo_id,))
    salida["resumen"] = (resumen or {}).get("resumen")
    # R-ING.3 — cuánto tardó cada parte del pedido que lo creó.
    salida["preparacion"] = (resumen or {}).get("preparacion")
    # Fase 8 — un reproceso (R8.9) es un trabajo diferido como una carga, y
    # la pantalla los tiene que poder distinguir.
    salida["operacion"] = (resumen or {}).get("operacion") or "ingesta"
    # La constancia de que se cargó sin clave de dedup, con el resultado: es
    # una decisión que se tomó al revisar, y tiene que verse al terminar y
    # cuando alguien mire esta carga dentro de un mes.
    salida["sin_clave_de_dedup"] = bool((resumen or {}).get("sin_clave_de_dedup"))
    # D93 — cuántas filas eran existentes, nuevas o con id desconocido.
    salida["reconocimiento"] = (resumen or {}).get("reconocimiento")
    # D92 · R-CAN-C.4/5 — si se puede detener, y el aviso de que cerrar la
    # ventana no lo hace. Detenida: cuántos lotes entraron y cuántos no.
    es_ingesta = salida["operacion"] == "ingesta"
    salida["detenible"] = es_ingesta and fila["estado"] in ACTIVOS
    if es_ingesta:
        salida["aviso_cerrar"] = AVISO_CERRAR_NO_DETIENE
    if fila["estado"] == DETENIDA:
        salida["detencion"] = {
            "lotes_procesados": fila["lotes_ok"],
            "lotes_sin_procesar": (fila["lotes_cancelados"] + fila["lotes_fallidos"]
                                   + fila["lotes_pendientes"]),
            "lotes_en_curso": fila["lotes_en_curso"],
            "filas_procesadas": int(fila["filas_procesadas"]),
            "filas_total": fila["filas_total"],
        }
    # D101 · R-ENV.2 — si no avanza, se dice, con lo que se puede hacer.
    salida.update(trabado(conn, trabajo_id, fila["estado"]))
    salida["intervenciones"] = intervenciones(conn, trabajo_id)
    if con_lotes:
        salida["lotes"] = lotes_de(conn, trabajo_id)
    salida["fallidos"] = lotes_de(conn, trabajo_id, solo_fallidos=True)
    return salida


# ── D101 · R-ENV.2 · Un trabajo no queda activo para siempre ─────────

def trabado(conn, trabajo_id, estado_del_trabajo=None):
    """`{trabado, sin_progreso_desde, minutos_sin_progreso, acciones}`.

    Trabado = activo (encolado o procesando) y sin ningún movimiento —un lote
    que empieza, termina o falla, o una intervención— desde hace más de
    `minutos_para_trabado()`. Se calcula al leer: no hay un proceso que lo
    marque, así que no puede faltar el que lo marque."""
    fila = db.una(conn, """
        select t.estado,
               greatest(t.creado_en,
                        (select max(l.actualizado_en) from ingesta_lote l
                          where l.trabajo_id = t.id),
                        (select max(i.creado_en) from ingesta_intervencion i
                          where i.trabajo_id = t.id)) as ultimo,
               extract(epoch from now() - greatest(
                        t.creado_en,
                        (select max(l.actualizado_en) from ingesta_lote l
                          where l.trabajo_id = t.id),
                        (select max(i.creado_en) from ingesta_intervencion i
                          where i.trabajo_id = t.id)))::int as segundos
          from ingesta_trabajo t where t.id = %s
    """, (trabajo_id,))
    if not fila:
        raise NoEncontrado(f"No existe el trabajo de ingesta {trabajo_id}.")
    activo = (estado_del_trabajo or fila["estado"]) in ACTIVOS
    esta_trabado = activo and fila["segundos"] > minutos_para_trabado() * 60
    return {"trabado": esta_trabado,
            "sin_progreso_desde": fila["ultimo"].isoformat() if fila["ultimo"] else None,
            "minutos_sin_progreso": fila["segundos"] // 60 if activo else None,
            "acciones_trabado": [ACCION_REANUDAR, ACCION_CERRAR] if esta_trabado else []}


def intervenciones(conn, trabajo_id):
    return [{**f, "creado_en": f["creado_en"].isoformat(),
             "sin_progreso_desde": (f["sin_progreso_desde"].isoformat()
                                    if f["sin_progreso_desde"] else None)}
            for f in db.todas(conn, """
                select accion, lotes, estado_anterior, sin_progreso_desde, actor_email,
                       actor_uid, creado_en
                  from ingesta_intervencion where trabajo_id = %s order by creado_en, id
            """, (trabajo_id,))]


def _exigir_trabado(conn, trabajo_id):
    trabajo = _trabajo(conn, trabajo_id)
    situacion = trabado(conn, trabajo_id, trabajo["estado"])
    if not situacion["trabado"]:
        raise Conflicto(
            "Este trabajo no está trabado: " + (
                f"avanzó hace {situacion['minutos_sin_progreso']} min; se puede intervenir "
                f"después de {minutos_para_trabado()} min sin progreso."
                if trabajo["estado"] in ACTIVOS else "ya terminó."),
            {"trabajo_id": trabajo_id, "estado": trabajo["estado"], "motivo": "no_trabado"})
    return trabajo, situacion


def _registrar_intervencion(conn, trabajo_id, accion, lotes, estado_anterior,
                            sin_progreso_desde, actor):
    db.ejecutar(conn, """
        insert into ingesta_intervencion
               (trabajo_id, accion, lotes, estado_anterior, sin_progreso_desde,
                actor_uid, actor_email)
        values (%s, %s, %s, %s, %s, %s, %s)
    """, (trabajo_id, accion, list(lotes), estado_anterior, sin_progreso_desde,
          getattr(actor, "uid", None), getattr(actor, "email", None)))


def reanudar_trabado(conn, trabajo_id, actor=None, encolador=None):
    """R-ENV.2 — vuelve a encolar los lotes que faltan de un trabajo
    trabado: los pendientes (nadie los tomó) y los que quedaron a mitad
    (`procesando`, la función murió). Reprocesar es seguro: la ingesta es
    idempotente y un envío **saltea a quien ya tiene registro en `envio`**
    en este trabajo, así que lo que ya salió no se repite."""
    trabajo, situacion = _exigir_trabado(conn, trabajo_id)
    lotes = db.todas(conn, """
        select indice, intentos, filas is not null as tiene_filas from ingesta_lote
         where trabajo_id = %s and estado in (%s, %s) order by indice
    """, (trabajo_id, LOTE_PENDIENTE, LOTE_PROCESANDO))
    sin_filas = [f["indice"] for f in lotes if not f["tiene_filas"]]
    if sin_filas:
        raise Conflicto(
            f"Los lotes {sin_filas} ya no tienen sus filas guardadas: no se pueden "
            f"reanudar. Cerralo y volvé a lanzarlo.", {"lotes": sin_filas})
    indices = [f["indice"] for f in lotes]
    db.ejecutar(conn, """update ingesta_lote set estado = %s, actualizado_en = now()
                          where trabajo_id = %s and estado = %s""",
                (LOTE_PENDIENTE, trabajo_id, LOTE_PROCESANDO))
    _registrar_intervencion(conn, trabajo_id, ACCION_REANUDAR, indices, trabajo["estado"],
                            situacion["sin_progreso_desde"], actor)
    conn.commit()
    encolador = encolador or crear_encolador()
    # Un sufijo propio: Cloud Tasks recuerda los nombres de las tareas que ya
    # pasaron, y sin él rechazaría estas por duplicadas.
    sufijo = int(time.time())
    for fila in lotes:
        encolador.encolar(trabajo_id, fila["indice"], intento=f"t{sufijo}-{fila['intentos']}")
    print(f"[ingesta] reanudado trabajo trabado={trabajo_id} lotes={indices} "
          f"por={getattr(actor, 'email', None) or getattr(actor, 'uid', None)}", flush=True)
    salida = estado(conn, trabajo_id)
    salida["reencolados"] = indices
    return salida


def cerrar_trabado(conn, trabajo_id, actor=None):
    """R-ENV.2 — cierra un trabajo trabado: los lotes que faltan pasan a
    `fallido` (se pueden reintentar después) y el trabajo queda «terminada
    con errores» —o «fallida» si no entró ninguno—. Deja de ser el activo de
    su destino: el mensaje se puede volver a enviar («No enviado aún» incluye a
    quien no recibió)."""
    trabajo, situacion = _exigir_trabado(conn, trabajo_id)
    indices = [f["indice"] for f in db.todas(conn, """
        select indice from ingesta_lote where trabajo_id = %s and estado in (%s, %s)
         order by indice""", (trabajo_id, LOTE_PENDIENTE, LOTE_PROCESANDO))]
    db.ejecutar(conn, """
        update ingesta_lote set estado = %s, reintentable = true, actualizado_en = now(),
               error = %s
         where trabajo_id = %s and estado in (%s, %s)
    """, (LOTE_FALLIDO, f"Cerrado a mano: el trabajo no avanzaba desde "
                        f"{situacion['sin_progreso_desde']}.",
          trabajo_id, LOTE_PENDIENTE, LOTE_PROCESANDO))
    _registrar_intervencion(conn, trabajo_id, ACCION_CERRAR, indices, trabajo["estado"],
                            situacion["sin_progreso_desde"], actor)
    conn.commit()
    _cerrar_si_termino(conn, trabajo_id)
    print(f"[ingesta] cerrado trabajo trabado={trabajo_id} lotes={indices} "
          f"por={getattr(actor, 'email', None) or getattr(actor, 'uid', None)}", flush=True)
    return estado(conn, trabajo_id)


def lotes_de(conn, trabajo_id, solo_fallidos=False):
    donde = "and estado = 'fallido'" if solo_fallidos else ""
    filas = db.todas(
        conn,
        f"""select indice, estado, intentos, filas_total, error, reintentable,
                   actualizado_en
              from ingesta_lote
             where trabajo_id = %s {donde}
             order by indice""",
        (trabajo_id,))
    return [
        {**f, "actualizado_en": f["actualizado_en"].isoformat()}
        for f in filas
    ]


def listar(conn, destino_tipo=None, destino_id=None, limite=20):
    """Las cargas de un destino, la más reciente primero. Es lo que deja
    volver a la pantalla y encontrar la carga de ayer."""
    filas = db.todas(
        conn,
        """select trabajo_id from v_ingesta_progreso
            where (%s::text is null or destino_tipo = %s)
              and (%s::bigint is null or destino_id = %s)
            order by creado_en desc
            limit %s""",
        (destino_tipo, destino_tipo, destino_id, destino_id, limite))
    return [estado(conn, f["trabajo_id"]) for f in filas]


# ── R-ASYNC.2 · Cada lote es una tarea ───────────────────────────────

# Lo que un resultado parcial aporta al consolidado. Las claves que se suman
# y las que se concatenan están separadas a propósito: sumar una lista o
# concatenar un entero no falla, da un resultado sin sentido.
SUMABLES = (
    "respuestas_escritas", "personas", "preguntas", "embebidas", "reutilizadas",
    "alias_registrados", "demograficos_completados",
    "membresias_nuevas", "membresias_existentes",
    "participaciones_nuevas", "participaciones_actualizadas",
    # Fase 8 — lo que la normalización dejó afuera (R8.1, R8.5).
    "descartadas_no_marcadas", "descartadas_no_respuesta",
    # Fase 8 — el reproceso (R8.9).
    "reembebidas", "sin_cambios", "borradas", "sin_consentimiento_reproceso",
    # R-UE — cuántos textos distintos se mandaron a embeber en el reproceso.
    "textos_embebidos",
    # R-TEM.6 — filas persona ↔ temática que dejó la carga.
    "tematicas_de_panelistas",
    # D85 — un envío de mensajes.
    "enviados", "fallidos", "salteados", "excluidos_al_enviar",
    # El borrado de una carga (`cargas_borrado`).
    "respuestas_borradas", "personas_dadas_de_baja", "personas_conservadas",
    # R-HIS (D95) — las que volvieron al valor de una carga anterior.
    "respuestas_revertidas",
    "personas_ya_procesadas",
)
CONCATENABLES = (
    "sin_mapear", "sin_mapear_detalle", "sin_consentimiento",
    "ids_persona_ingestados", "discrepancias_demograficas",
    "excluidas_por_demografica", "membresias_en_baja",
)


def _tomar_lote(conn, trabajo_id, indice, retomar=False):
    """Marca el lote como en curso y devuelve su trabajo. `None` si ya está.

    El `update ... where estado in (...)` en una sola sentencia es lo que
    hace segura la entrega duplicada: Cloud Tasks puede despachar la misma
    tarea dos veces, y de dos tareas simultáneas sobre el mismo lote solo una
    gana la fila. La otra ve `None` y se va sin trabajar.
    """
    # D101 — `retomar`: es un reintento de Cloud Tasks, así que el intento
    # anterior ya terminó (falló o la función murió). Si dejó el lote
    # `procesando`, sin esto quedaría así para siempre.
    estados = (LOTE_PENDIENTE, LOTE_FALLIDO, LOTE_PROCESANDO) if retomar \
        else (LOTE_PENDIENTE, LOTE_FALLIDO)
    fila = db.una(
        conn,
        """update ingesta_lote
              set estado = %s, intentos = intentos + 1,
                  actualizado_en = now(), error = null, reintentable = null
            where trabajo_id = %s and indice = %s
              and estado = any(%s)
        returning id, filas, filas_total, intentos""",
        (LOTE_PROCESANDO, trabajo_id, indice, list(estados)))
    if not fila:
        return None
    # Tomar un lote **reabre** el trabajo, venga del estado que venga. No es
    # solo para el `encolada → procesando` del principio: un trabajo cuyo
    # único lote falló queda en un estado terminal, y el reintento
    # automático de Cloud Tasks vuelve por acá sin pasar por `reintentar()`.
    # Si no se reabriera, ese lote entraría bien y el trabajo seguiría
    # diciendo «fallida» para siempre.
    db.ejecutar(
        conn,
        """update ingesta_trabajo
              set estado = %s, terminado_en = null, resumen = null
            where id = %s and estado not in (%s, %s)""",
        (PROCESANDO, trabajo_id, PROCESANDO, DETENIDA))
    conn.commit()
    return fila


def _estado_del_lote(conn, trabajo_id, indice):
    fila = db.una(conn, "select estado from ingesta_lote "
                        " where trabajo_id = %s and indice = %s",
                  (trabajo_id, indice))
    return fila["estado"] if fila else None


def _trabajo(conn, trabajo_id):
    fila = db.una(
        conn,
        "select id, destino_tipo, destino_id, plan, estado, lotes_total "
        "  from ingesta_trabajo where id = %s",
        (trabajo_id,))
    if not fila:
        raise NoEncontrado(f"No existe el trabajo de ingesta {trabajo_id}.")
    return fila


def _ingestar_el_lote(conn_boveda, conn_semantica, trabajo, filas, proveedor):
    """Despacha a la ingesta de siempre, con la rebanada de este lote.

    Acá no hay lógica de ingesta: hay una elección de destino. Es
    deliberado —ver el encabezado del módulo—, y es lo que hace que el gate
    de consentimiento, el guardrail de PII y la idempotencia valgan igual por
    esta vía sin haberlos vuelto a escribir.
    """
    from . import cargas, cargas_borrado, encuestas, ingesta, mensajes, reproceso

    plan = trabajo["plan"] or {}
    # D85 · R-CF.5 — un envío no es una ingesta: su lote son personas a las
    # que se les manda un mensaje. El gate se reaplica en el lote.
    if plan.get("operacion") == mensajes.OPERACION:
        return mensajes.procesar_lote(conn_boveda, plan, filas,
                                      trabajo_id=trabajo["id"])
    # Borrar una carga (D78) tampoco es una ingesta: su lote son personas,
    # y lo que hace con cada una lo decide `cargas_borrado`.
    if plan.get("operacion") == cargas_borrado.OPERACION:
        return cargas_borrado.procesar_lote(conn_boveda, conn_semantica, plan,
                                            filas)
    # Fase 8 · R8.9 — un reproceso no lee filas de un archivo: su lote son
    # ids de respuestas ya ingestadas. Tampoco es una segunda ingesta: no
    # resuelve identidades, no crea individuos ni toca la bóveda; recompone
    # el texto con `ingesta.respuesta_de` —la misma de siempre— y escribe por
    # `semantica.escribir_respuestas` (R-UE), con el guardia de PII y el gate de
    # consentimiento re-evaluado en cada lote.
    if plan.get("operacion") == reproceso.OPERACION:
        return reproceso.procesar_lote(conn_boveda, conn_semantica, plan,
                                       filas, proveedor)
    comunes = {
        "columna_id": plan.get("columna_id") or "id_en_origen",
        "origen": plan.get("origen"),
        "proveedor": proveedor,
        "demograficas": plan.get("demograficas"),
        "tipo_identificador": plan.get("tipo_identificador"),
        # Fase 8 — la configuración de normalización de la carga, para que
        # quede guardada con el cuestionario. Las decisiones por pregunta ya
        # viajan adentro de cada pregunta del plan.
        "normalizacion": plan.get("normalizacion"),
    }
    # D110 — la ruta ya no congela en el plan las columnas que identifican,
    # pero un trabajo encolado, detenido o fallido antes de eso se procesa con
    # el plan que tenía. Lo que se eligió está en `identificacion`.
    identificacion = plan.get("identificacion") or {}
    preguntas = ingesta.sin_identificadoras(
        plan.get("preguntas"), plan.get("demograficas"),
        identificacion.get("columna_id"), identificacion.get("columna_respuesta"))
    if trabajo["destino_tipo"] == "encuesta":
        return encuestas.ingestar(conn_boveda, conn_semantica,
                                  trabajo["destino_id"], preguntas, filas,
                                  **comunes)
    # R-CAN.1 (D88) — los canales que se declararon al confirmar, congelados
    # en el plan como todo lo demás.
    return cargas.ingestar(conn_boveda, conn_semantica, trabajo["destino_id"],
                           preguntas, filas, **comunes,
                           canales_aceptados=plan.get("canales_aceptados"),
                           canales_declarados_por=plan.get("canales_declarados_por"),
                           trabajo_id=trabajo["id"],
                           canales_para=plan.get("canales_para"))


def procesar_lote(conn_boveda, conn_semantica, trabajo_id, indice,
                  proveedor=None, reintento=0, ultimo_intento=False):
    """Procesa un lote. Es lo que corre la tarea de Cloud Tasks.

    Devuelve `{estado, ...}`. **No** levanta la excepción de un fallo de
    datos: la deja registrada y devuelve `fallido`, porque propagarla haría
    que Cloud Tasks reintentara algo que no se arregla reintentando. Un
    fallo transitorio sí se propaga, que es como se pide el reintento.

    D101 · R-ENV.2 — `reintento` es el número de reintento de Cloud Tasks
    (0 la primera vez) y `ultimo_intento`, si no le queda otro. En el
    último, un fallo transitorio **no** se propaga: el lote queda `fallido`
    y el trabajo se cierra «con errores», en lugar de quedar activo para
    siempre esperando un reintento que no va a llegar.
    """
    trabajo = _trabajo(conn_boveda, trabajo_id)
    # D92 · R-CAN-C.4 — una tarea de Cloud Tasks que ya estaba encolada
    # cuando se detuvo la ingesta llega igual: **verifica el estado al
    # empezar** y se va sin procesar. Vale también para el reintento
    # automático de un lote fallido: detener es detener.
    if trabajo["estado"] == DETENIDA or _estado_del_lote(
            conn_boveda, trabajo_id, indice) == LOTE_CANCELADO:
        return {"estado": LOTE_CANCELADO, "trabajo_id": trabajo_id,
                "indice": indice}
    lote = _tomar_lote(conn_boveda, trabajo_id, indice, retomar=bool(reintento))
    if lote is None:
        # Ya lo tomó otra tarea, o ya terminó. Las dos cosas son normales con
        # entrega duplicada y ninguna es un error.
        return {"estado": "ya_tomado", "trabajo_id": trabajo_id, "indice": indice}
    if lote["filas"] is None:
        _marcar_fallido(conn_boveda, trabajo_id, indice,
                        "Las filas de este lote ya se purgaron: no hay con qué "
                        "reprocesarlo. Volvé a cargar el archivo.",
                        reintentable=False)
        _cerrar_si_termino(conn_boveda, trabajo_id)
        return {"estado": LOTE_FALLIDO, "trabajo_id": trabajo_id, "indice": indice}

    try:
        resultado = _ingestar_el_lote(
            conn_boveda, conn_semantica, trabajo, lote["filas"], proveedor)
    except Exception as error:  # noqa: BLE001
        conn_semantica.rollback()
        conn_boveda.rollback()
        reintentable = not isinstance(error, (ErrorDeDatos, DatosInvalidos))
        mensaje = str(error)
        if reintentable and ultimo_intento:
            mensaje = f"{mensaje} (agotó los reintentos automáticos)"
        _marcar_fallido(conn_boveda, trabajo_id, indice, mensaje,
                        reintentable=reintentable)
        _cerrar_si_termino(conn_boveda, trabajo_id)
        if reintentable and ultimo_intento:
            print(f"[ingesta] lote agotó los reintentos trabajo={trabajo_id} "
                  f"indice={indice}", flush=True)
            return {"estado": LOTE_FALLIDO, "trabajo_id": trabajo_id, "indice": indice,
                    "error": mensaje, "reintentable": True, "agoto_reintentos": True}
        if reintentable:
            # Se propaga: el 5xx es lo que le dice a Cloud Tasks que lo
            # vuelva a intentar con espera creciente.
            raise
        return {"estado": LOTE_FALLIDO, "trabajo_id": trabajo_id,
                "indice": indice, "error": str(error), "reintentable": False}

    conn_semantica.commit()
    db.ejecutar(
        conn_boveda,
        """update ingesta_lote
              set estado = %s, resultado = %s::jsonb, error = null,
                  reintentable = null, actualizado_en = now()
            where trabajo_id = %s and indice = %s""",
        (LOTE_OK, json.dumps(resultado, default=str), trabajo_id, indice))
    conn_boveda.commit()

    cierre = _cerrar_si_termino(conn_boveda, trabajo_id)
    _al_terminar(conn_boveda, conn_semantica, trabajo, cierre)
    return {"estado": LOTE_OK, "trabajo_id": trabajo_id, "indice": indice,
            "resultado": resultado, "trabajo": cierre}


def _al_terminar(conn_boveda, conn_semantica, trabajo, cierre):
    """Lo que una operación hace cuando su último lote cierra el trabajo
    **entero bien**. Hoy, solo el borrado de una carga: borrar el
    cuestionario y la carga recién cuando no queda ninguna persona por
    procesar. Con lotes fallidos no corre: se reintentan y el lote que
    cierre después lo dispara."""
    from . import cargas_borrado

    plan = trabajo.get("plan") or {}
    if (cierre and cierre["estado"] == TERMINADA
            and plan.get("operacion") == cargas_borrado.OPERACION):
        cargas_borrado.al_terminar_el_trabajo(conn_boveda, conn_semantica, plan)


def _marcar_fallido(conn, trabajo_id, indice, mensaje, reintentable):
    db.ejecutar(
        conn,
        """update ingesta_lote
              set estado = %s, error = %s, reintentable = %s,
                  actualizado_en = now()
            where trabajo_id = %s and indice = %s""",
        (LOTE_FALLIDO, mensaje[:4000], reintentable, trabajo_id, indice))
    conn.commit()


# ── Consolidación ────────────────────────────────────────────────────

def consolidar(conn, trabajo_id):
    """Junta los resultados parciales en el mismo resumen que devolvía la
    ingesta sincrónica.

    Lo que se suma se suma y lo que es una lista se concatena, sin repetir:
    un `id_persona` que aparece en dos lotes es la misma persona, y contarla
    dos veces haría que el resumen de una carga partida no coincida con el de
    la misma carga entera. Esa coincidencia es lo que esta función existe
    para sostener.
    """
    filas = db.todas(
        conn,
        "select resultado from ingesta_lote "
        " where trabajo_id = %s and estado = 'ok' order by indice",
        (trabajo_id,))
    resumen = {clave: 0 for clave in SUMABLES}
    listas = {clave: [] for clave in CONCATENABLES}
    extras = {}
    for fila in filas:
        parcial = fila["resultado"] or {}
        for clave in SUMABLES:
            valor = parcial.get(clave)
            if isinstance(valor, (int, float)):
                resumen[clave] += valor
        for clave in CONCATENABLES:
            valor = parcial.get(clave)
            if isinstance(valor, list):
                listas[clave].extend(valor)
        # Lo que no es ni sumable ni lista —`ref_estudio`, `encuesta_id`,
        # `tipo_identificador`, `sin_panel`— es igual en todos los lotes: se
        # toma el del primero que lo traiga.
        for clave, valor in parcial.items():
            if clave not in SUMABLES and clave not in CONCATENABLES \
                    and clave not in extras and not isinstance(valor, (list, dict)):
                extras[clave] = valor

    for clave, valores in listas.items():
        # `dict.fromkeys` conserva el orden y saca repetidos; lo que no es
        # hashable —los detalles son dicts— se deja tal cual.
        try:
            resumen[clave] = list(dict.fromkeys(valores))
        except TypeError:
            resumen[clave] = valores
    resumen.update(extras)
    return resumen


def _cerrar_si_termino(conn, trabajo_id):
    """Si no queda ningún lote por hacer, consolida y cierra el trabajo.

    Lo llama **cada** tarea al terminar, no una tarea coordinadora: con
    varias en paralelo, la última en terminar es la que encuentra el conteo
    completo y el `update` condicional hace que solo una cierre.
    """
    fila = _fila_de_progreso(conn, trabajo_id)
    if fila["lotes_pendientes"] or fila["lotes_en_curso"]:
        return None
    if fila["estado"] == DETENIDA:
        # D92 — el lote que estaba en curso al detener terminó: la detenida
        # sigue detenida, con el resumen de lo que sí entró.
        resumen = consolidar(conn, trabajo_id)
        db.ejecutar(conn, "update ingesta_trabajo set resumen = %s::jsonb "
                          " where id = %s and estado = %s",
                    (json.dumps(resumen, default=str), trabajo_id, DETENIDA))
        conn.commit()
        return {"estado": DETENIDA, "resumen": resumen}

    if fila["lotes_ok"] == fila["lotes_total"]:
        nuevo = TERMINADA
    elif fila["lotes_ok"]:
        nuevo = TERMINADA_CON_ERRORES
    else:
        # Ni uno entró. Se distingue de la anterior porque no hay nada que
        # conservar y conviene rehacer la carga entera.
        nuevo = FALLIDA

    resumen = consolidar(conn, trabajo_id)
    db.ejecutar(
        conn,
        """update ingesta_trabajo
              set estado = %s, resumen = %s::jsonb, terminado_en = now()
            where id = %s and estado not in (%s, %s, %s, %s)""",
        (nuevo, json.dumps(resumen, default=str), trabajo_id,
         TERMINADA, TERMINADA_CON_ERRORES, FALLIDA, DETENIDA))
    conn.commit()
    return {"estado": nuevo, "resumen": resumen}


# ── R-ASYNC.4 · Reintentar un lote suelto ────────────────────────────

def reintentar(conn, trabajo_id, indice=None, encolador=None):
    """Vuelve a encolar los lotes fallidos de un trabajo, o uno solo.

    **Sin rehacer la carga completa**, que es el punto: los lotes que
    entraron quedaron escritos y reprocesarlos sería gastar embeddings de
    nuevo. Y reprocesar el fallido es seguro porque la ingesta es idempotente
    —el upsert por `(individuo, pregunta)`, la membresía por `(panel,
    persona)` y la participación por `(encuesta, persona)`—.
    """
    if _trabajo(conn, trabajo_id)["estado"] == DETENIDA:
        # D92 — reintentar los fallidos reabriría el trabajo con sus lotes
        # cancelados sin tocar, y cerraría «con errores» lo que alguien
        # detuvo a propósito. Primero se reanuda.
        raise Conflicto(
            "Esta ingesta está detenida: reanudala para seguir.",
            {"trabajo_id": trabajo_id, "estado": DETENIDA})
    donde = "and indice = %s" if indice is not None else ""
    parametros = [trabajo_id] + ([indice] if indice is not None else [])
    fallidos = db.todas(
        conn,
        f"""select indice, intentos, filas is not null as tiene_filas
              from ingesta_lote
             where trabajo_id = %s and estado = 'fallido' {donde}
             order by indice""",
        tuple(parametros))
    if not fallidos:
        raise Conflicto(
            "No hay lotes fallidos para reintentar en esta carga."
            if indice is None else
            f"El lote {indice} no está fallido: no hay nada que reintentar.",
            {"trabajo_id": trabajo_id})

    sin_filas = [f["indice"] for f in fallidos if not f["tiene_filas"]]
    if sin_filas:
        raise Conflicto(
            f"Los lotes {sin_filas} ya no tienen sus filas guardadas (se "
            f"purgaron), así que no se pueden reprocesar. Volvé a cargar el "
            f"archivo.", {"lotes": sin_filas})

    # Vuelven a `pendiente` antes de encolar: si quedaran en `fallido`, el
    # trabajo seguiría contándose como terminado y la tarea nueva se
    # encontraría con un cierre ya hecho.
    db.ejecutar(
        conn,
        f"""update ingesta_lote set estado = %s, actualizado_en = now()
             where trabajo_id = %s and estado = 'fallido' {donde}""",
        tuple([LOTE_PENDIENTE] + parametros))
    db.ejecutar(
        conn,
        """update ingesta_trabajo
              set estado = %s, terminado_en = null, resumen = null
            where id = %s""",
        (PROCESANDO, trabajo_id))
    conn.commit()

    encolador = encolador or crear_encolador()
    for fila in fallidos:
        encolador.encolar(trabajo_id, fila["indice"], intento=fila["intentos"])
    salida = estado(conn, trabajo_id)
    salida["reencolados"] = [f["indice"] for f in fallidos]
    return salida


# ── D92 · R-CAN-C.4 · Detener una ingesta en curso, y reanudarla ─────

# Lo que se puede detener: una ingesta (de una carga o de una encuesta). Un
# envío de mensajes, un borrado o un reproceso tienen su propia lógica de
# fin, y cortarlos a mitad no es lo que pide esta acción.
OPERACIONES_DETENIBLES = (None, "ingesta")

AVISO_CERRAR_NO_DETIENE = (
    "El procesamiento sigue en el servidor aunque cierres esta ventana. Para "
    "frenarlo, usá «Detener ingesta».")


def detener(conn, trabajo_id, actor=None):
    """Detiene una ingesta encolada o procesando.

    Los lotes **pendientes** pasan a `cancelado` y no se procesan; un lote que
    ya estaba **procesando** termina su transacción —no se corta a mitad de un
    lote—; el trabajo pasa a `detenida`, que no es activa: no bloquea una
    ingesta nueva para el mismo destino. Lo que entró, entró: para sacarlo
    está el borrado de la carga (R-EU.10).

    Las tareas de Cloud Tasks ya encoladas no se borran de la cola: el
    procesador mira el estado al empezar y las descarta (`procesar_lote`).
    """
    trabajo = _trabajo(conn, trabajo_id)
    operacion = (trabajo["plan"] or {}).get("operacion")
    if operacion not in OPERACIONES_DETENIBLES:
        raise Conflicto("Solo se puede detener una ingesta.",
                        {"trabajo_id": trabajo_id, "operacion": operacion})
    if trabajo["estado"] not in ACTIVOS:
        raise Conflicto(
            "Esta ingesta ya no está en curso: no hay nada que detener.",
            {"trabajo_id": trabajo_id, "estado": trabajo["estado"]})
    # Primero el trabajo y después los lotes, en la misma transacción: una
    # tarea que toma un lote entre las dos sentencias encuentra el trabajo
    # detenido y no lo reabre (`_tomar_lote`).
    db.ejecutar(conn,
                "update ingesta_trabajo set estado = %s, terminado_en = now() "
                " where id = %s",
                (DETENIDA, trabajo_id))
    canceladas = db.ejecutar(
        conn,
        """update ingesta_lote set estado = %s, actualizado_en = now()
            where trabajo_id = %s and estado = %s""",
        (LOTE_CANCELADO, trabajo_id, LOTE_PENDIENTE))
    conn.commit()
    print(f"[ingesta] detenida trabajo={trabajo_id} lotes_cancelados={canceladas} "
          f"por={getattr(actor, 'uid', None)}", flush=True)
    # Si no quedaba ninguno en curso, el resumen de lo que entró se arma ya.
    _cerrar_si_termino(conn, trabajo_id)
    salida = estado(conn, trabajo_id)
    salida["lotes_cancelados_ahora"] = canceladas
    return salida


def reanudar(conn, trabajo_id, encolador=None):
    """Vuelve a encolar los lotes cancelados de una ingesta detenida.

    El trabajo vuelve a `procesando`, y con eso a ser el activo de su
    destino: si mientras estuvo detenido se lanzó otra ingesta para el mismo
    destino, el índice de la 0029 lo rechaza con `IngestaEnCurso`.
    """
    trabajo = _trabajo(conn, trabajo_id)
    if trabajo["estado"] != DETENIDA:
        raise Conflicto("Solo se puede reanudar una ingesta detenida.",
                        {"trabajo_id": trabajo_id, "estado": trabajo["estado"]})
    cancelados = db.todas(
        conn,
        """select indice, intentos, filas is not null as tiene_filas
             from ingesta_lote where trabajo_id = %s and estado = %s
            order by indice""",
        (trabajo_id, LOTE_CANCELADO))
    if not cancelados:
        raise Conflicto("Esta ingesta no tiene lotes cancelados para reanudar.",
                        {"trabajo_id": trabajo_id})
    sin_filas = [f["indice"] for f in cancelados if not f["tiene_filas"]]
    if sin_filas:
        raise Conflicto(
            f"Los lotes {sin_filas} ya no tienen sus filas guardadas: no se "
            f"pueden reanudar. Volvé a cargar el archivo.", {"lotes": sin_filas})
    db.ejecutar(conn, "savepoint antes_de_reanudar")
    try:
        db.ejecutar(conn,
                    "update ingesta_trabajo set estado = %s, terminado_en = null, "
                    "       resumen = null where id = %s",
                    (PROCESANDO, trabajo_id))
    except psycopg.errors.UniqueViolation as error:
        db.ejecutar(conn, "rollback to savepoint antes_de_reanudar")
        if getattr(error.diag, "constraint_name", None) != INDICE_UNO_ACTIVO:
            raise
        conn.rollback()
        raise _en_curso(trabajo["destino_tipo"], trabajo["destino_id"],
                        trabajo_activo(conn, trabajo["destino_tipo"],
                                       trabajo["destino_id"])) from None
    db.ejecutar(conn,
                """update ingesta_lote set estado = %s, actualizado_en = now()
                    where trabajo_id = %s and estado = %s""",
                (LOTE_PENDIENTE, trabajo_id, LOTE_CANCELADO))
    conn.commit()

    encolador = encolador or crear_encolador()
    # El nombre de la tarea lleva el intento: la que se encoló al confirmar
    # ya pasó por la cola (y se descartó), y Cloud Tasks recuerda su nombre.
    # Un sufijo por reanudación evita que la rechace por duplicada.
    sufijo = int(time.time())
    for fila in cancelados:
        encolador.encolar(trabajo_id, fila["indice"],
                          intento=f"r{sufijo}-{fila['intentos']}")
    salida = estado(conn, trabajo_id)
    salida["reencolados"] = [f["indice"] for f in cancelados]
    return salida
