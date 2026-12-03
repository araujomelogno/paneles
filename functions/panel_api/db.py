"""Conexiones a los dos stores.

En producción cada DSN apunta a su instancia de Cloud SQL (a través del
socket del conector o de la IP privada de la VPC). En desarrollo y en las
pruebas, a un Postgres local. El código de dominio no conoce el DSN: recibe
una conexión ya abierta.
"""

import contextlib
import os

import psycopg
from psycopg.rows import dict_row

from . import config

# ── D100 · R-AUD.4 · Cuidar las conexiones ───────────────────────────
#
# La bóveda es un `db-f1-micro`: 25 conexiones, 3 reservadas para el
# superusuario. El 02/12 unos pedidos cortados por tiempo siguieron con su
# conexión abierta y, con un envío en paralelo, la agotaron para toda la
# aplicación. Toda conexión nace con tres límites:
#
# * **conectar**: 10 s. Una base saturada contesta rápido que no, o no
#   contesta: esperar más solo apila pedidos.
# * **una sentencia** (`statement_timeout`): menor que el tiempo de quien
#   espera. La función `api` vive detrás de Hosting, que corta a los 60 s:
#   50 s. Las tareas de Cloud Tasks tienen 1800 s: 600 s.
# * **una transacción quieta** (`idle_in_transaction_session_timeout`): si
#   el proceso que la abrió muere o se cuelga, la base la cierra sola y
#   libera la conexión. Holgado, porque una consulta semántica espera a
#   Claude con la transacción abierta.
#
# Los scripts (migraciones, verificaciones) no pasan perfil: sin límite de
# sentencia, solo el de conectar.
TIEMPO_CONEXION_S = 10
PERFILES = {
    "api": {"sentencia_s": 50, "inactiva_s": 180},
    "tarea": {"sentencia_s": 600, "inactiva_s": 1200},
}


def _segundos(nombre, defecto):
    try:
        return max(1, int(os.environ.get(nombre) or defecto))
    except ValueError:
        return defecto


def opciones_de_conexion(perfil=None):
    """Los parámetros con que se abre cada conexión (R-AUD.4). El
    `application_name` dice de qué función es cada conexión en
    `pg_stat_activity`: así se verifica el presupuesto en producción."""
    opciones = {"connect_timeout": _segundos("DB_TIEMPO_CONEXION_S", TIEMPO_CONEXION_S),
                "application_name": f"paneles-{perfil}" if perfil else "paneles"}
    limites = PERFILES.get(perfil)
    if limites:
        sentencia = _segundos(
            "DB_TIEMPO_SENTENCIA_TAREA_S" if perfil == "tarea" else "DB_TIEMPO_SENTENCIA_S",
            limites["sentencia_s"])
        inactiva = max(sentencia, limites["inactiva_s"])
        opciones["options"] = (f"-c statement_timeout={sentencia * 1000} "
                               f"-c idle_in_transaction_session_timeout={inactiva * 1000}")
    return opciones


@contextlib.contextmanager
def conectar(dsn, nombre=None, perfil=None):
    """Conexión con filas como dict y transacción explícita.

    `nombre` es cuál de los dos stores es, y existe para el día que la
    conexión falle en producción. El error de psycopg nombra la IP y nada
    más; con dos instancias distintas, saber cuál de las dos no contesta es
    la diferencia entre mirar el conector de VPC y mirar la base
    equivocada. El DSN **no** se incluye nunca: lleva la contraseña.
    """
    try:
        conn = psycopg.connect(dsn, row_factory=dict_row, **opciones_de_conexion(perfil))
    except psycopg.OperationalError as error:
        if not nombre:
            raise
        raise psycopg.OperationalError(
            f"no se pudo conectar al store «{nombre}»: {error}") from error
    # Solo el `connect` va adentro del `try`: un `OperationalError` que pase
    # trabajando —la conexión que se corta a mitad de una ingesta larga— no
    # es un fallo de conexión y etiquetarlo así mandaría a mirar la red.
    with conn:
        yield conn


@contextlib.contextmanager
def boveda(cfg=None):
    cfg = cfg or config.cargar()
    with conectar(cfg.dsn_boveda, "bóveda") as conn:
        yield conn


@contextlib.contextmanager
def semantica(cfg=None):
    cfg = cfg or config.cargar()
    with conectar(cfg.dsn_semantica, "semántico") as conn:
        yield conn


# ── Lo que la pantalla tiene que entender (R-AUD.4) ───────────────────

MENSAJE_BASE_OCUPADA = (
    "La base de datos está ocupada en este momento. Probá de nuevo en unos segundos; "
    "si sigue pasando, avisá a quien administra el sistema.")
MENSAJE_TIEMPO_AGOTADO = (
    "La operación tardó demasiado y se cortó sin guardar nada. Si era una lista grande, "
    "probá con menos personas o de nuevo en un momento.")


def traducir_error(error):
    """`(status, cuerpo)` para un error de la base que no es un bug: sin
    conexiones libres o una sentencia cortada por tiempo. `None` si no es
    ninguno de esos. Sin el texto de psycopg, que puede traer datos."""
    texto = str(error or "")
    if isinstance(error, psycopg.errors.QueryCanceled) or "statement timeout" in texto:
        return 503, {"error": "tiempo_agotado", "mensaje": MENSAJE_TIEMPO_AGOTADO}
    if isinstance(error, (psycopg.errors.TooManyConnections,
                          psycopg.errors.InsufficientResources)) \
            or "remaining connection slots" in texto or "too many clients" in texto:
        return 503, {"error": "base_ocupada", "mensaje": MENSAJE_BASE_OCUPADA}
    if isinstance(error, psycopg.OperationalError) and (
            "timeout expired" in texto or "could not connect" in texto
            or "no se pudo conectar" in texto):
        return 503, {"error": "base_ocupada", "mensaje": MENSAJE_BASE_OCUPADA}
    return None


def una(conn, sql, params=()):
    with conn.cursor() as cur:
        cur.execute(sql, params)
        return cur.fetchone()


def todas(conn, sql, params=()):
    with conn.cursor() as cur:
        cur.execute(sql, params)
        return cur.fetchall()


def ejecutar(conn, sql, params=()):
    with conn.cursor() as cur:
        cur.execute(sql, params)
        return cur.rowcount
