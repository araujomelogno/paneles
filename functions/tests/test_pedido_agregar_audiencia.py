"""PEDIDO «Agregar audiencia se corta por tiempo y agota las conexiones»
(D100), contra Postgres de verdad.

Definition of Done del pedido:

* Agregar 1.000 personas desde una consulta demográfica termina en pocos
  segundos, y la cantidad de sentencias **no crece con las personas**
  (R-AUD.1).
* Un fallo a mitad no deja participaciones ni registro, y un reintento del
  mismo paso no duplica el registro (R-AUD.2).
* Por encima del umbral corre en segundo plano, todo o nada (R-AUD.3).
* Cada conexión nace con tiempo máximo de conexión, de sentencia y de
  transacción quieta, y dice de qué función es en `pg_stat_activity`; lo que
  paneles puede abrir a la vez no pasa del tope; y los errores de la base que
  no son bugs vuelven como un 503 que se entiende (R-AUD.4).
"""

import contextlib
import pathlib
import time

import psycopg
import pytest

from panel_api import conexiones, contexto, db, encuestas, paneles, preferencias, ruteo
from panel_api.errores import Conflicto

from conftest import VERSION_TEXTO

RAIZ = pathlib.Path(__file__).resolve().parents[2]


def _personas(conn, n, prefijo="p"):
    """`n` personas con contacto y consentimiento de contacto, en dos
    sentencias: dar de alta mil de a una haría lenta la prueba, no el código."""
    ids = [str(f["id_persona"]) for f in db.todas(conn, f"""
        insert into persona (nombre, email)
        select '{prefijo}' || g, '{prefijo}' || g || '@ej.uy' from generate_series(1, %s) g
        returning id_persona""", (n,))]
    db.ejecutar(conn, """
        insert into consentimiento (id_persona, finalidad, version_texto)
        select unnest(%s::uuid[]), 'contacto_participacion', %s""", (ids, VERSION_TEXTO))
    conn.commit()
    return ids


def _encuesta(ctx, actor):
    _, encuesta = ruteo.despachar("POST", "/encuestas", {
        "nombre": "Ola grande", "tipo": "independiente", "fecha_campo": "2026-12-01"},
        {}, actor("admin"), ctx)
    return encuesta


def _cuerpo(ids, semilla="s1"):
    return {"resultado": {"items": [{"id_persona": i} for i in ids],
                          "seleccion": {"modo": "aleatorio", "semilla": semilla}},
            # Un criterio que el agregado no cambia: «nunca respondió».
            "definicion": {"criterios": [{"tipo": "demografico", "dimension": "participacion",
                                          "relacion": "respondio", "operador": "not_in",
                                          "ventana": {"tipo": "siempre"}}]},
            "segmento_completo": True}


def _agregar(ctx, actor, encuesta_id, cuerpo):
    return ruteo.despachar("POST", f"/encuestas/{encuesta_id}/audiencia", cuerpo, {},
                           actor("admin"), ctx)


def _cuantas(conn, tabla, encuesta_id):
    return db.una(conn, f"select count(*)::int as n from {tabla} where encuesta_id = %s",
                  (encuesta_id,))["n"]


@contextlib.contextmanager
def _contar_sentencias(monkeypatch):
    """Cuántas sentencias manda el código de dominio (por `db`)."""
    contador = {"n": 0}
    for nombre in ("una", "todas", "ejecutar"):
        original = getattr(db, nombre)

        def envoltura(*args, _original=original, **kwargs):
            contador["n"] += 1
            return _original(*args, **kwargs)

        monkeypatch.setattr(db, nombre, envoltura)
    yield contador
    monkeypatch.undo()


# ════════════════════════════════════════════════════════════════════
#  R-AUD.1 · Una sola sentencia
# ════════════════════════════════════════════════════════════════════

def test_agregar_mil_personas_termina_en_pocos_segundos(ctx, actor):
    ids = _personas(ctx.boveda, 1000)
    encuesta = _encuesta(ctx, actor)
    inicio = time.monotonic()
    status, salida = _agregar(ctx, actor, encuesta["id"], _cuerpo(ids))
    duracion = time.monotonic() - inicio
    assert status == 200 and salida["agregadas"] == 1000
    assert _cuantas(ctx.boveda, "participacion", encuesta["id"]) == 1000
    assert duracion < 5, f"tardó {duracion:.1f} s"


def test_las_sentencias_de_convocar_no_crecen_con_las_personas(conn_boveda, monkeypatch):
    ids = _personas(conn_boveda, 300)
    chica = encuestas.crear(conn_boveda, None, "Chica", fecha_campo="2026-12-01",
                            tipo=encuestas.INDEPENDIENTE)
    grande = encuestas.crear(conn_boveda, None, "Grande", fecha_campo="2026-12-01",
                             tipo=encuestas.INDEPENDIENTE)
    with _contar_sentencias(monkeypatch) as pocas:
        encuestas.convocar(conn_boveda, chica["id"], ids[:3], a_mano=True)
    with _contar_sentencias(monkeypatch) as muchas:
        encuestas.convocar(conn_boveda, grande["id"], ids, a_mano=True)
    assert muchas["n"] == pocas["n"]
    assert _cuantas(conn_boveda, "participacion", grande["id"]) == 300


def test_registrar_respuestas_importadas_es_una_sentencia_por_lote(conn_boveda, monkeypatch):
    ids = _personas(conn_boveda, 200)
    encuesta = encuestas.crear(conn_boveda, None, "Importada", fecha_campo="2026-12-01",
                               tipo=encuestas.INDEPENDIENTE)
    encuestas.convocar(conn_boveda, encuesta["id"], ids[:50], a_mano=True)
    with _contar_sentencias(monkeypatch) as sentencias:
        salida = encuestas.registrar_participacion_importada(conn_boveda, encuesta["id"], ids)
    assert sentencias["n"] == 2
    assert salida == {"participaciones_nuevas": 150, "participaciones_actualizadas": 50}
    filas = db.todas(conn_boveda, """select convocado, respondio, origen from participacion
                                      where encuesta_id = %s""", (encuesta["id"],))
    assert all(f["respondio"] for f in filas)
    assert sum(1 for f in filas if f["convocado"]) == 50          # las convocadas siguen así


def test_un_panel_desde_una_consulta_suma_las_membresias_de_una_vez(conn_boveda, monkeypatch):
    ids = _personas(conn_boveda, 120)
    with _contar_sentencias(monkeypatch) as chico:
        paneles.desde_consulta(conn_boveda, "Chico", {"items": [{"id_persona": i}
                                                                for i in ids[:2]]})
    with _contar_sentencias(monkeypatch) as grande:
        salida = paneles.desde_consulta(conn_boveda, "Grande", {"items": [
            {"id_persona": i} for i in ids]})
    assert grande["n"] == chico["n"]
    assert (salida["altas"], salida["ya_eran_miembros"]) == (120, 0)


def test_los_canales_en_bloque_no_reactivan_a_quien_revoco(conn_boveda):
    ids = _personas(conn_boveda, 4)
    db.ejecutar(conn_boveda, "update persona set celular = '+59899000001' where id_persona = %s",
                (ids[0],))
    preferencias.otorgar(conn_boveda, ids[1], preferencias.EMAIL, "v1")
    preferencias.revocar(conn_boveda, ids[1], preferencias.EMAIL)
    registradas = preferencias.otorgar_a_varios(conn_boveda, ids, preferencias.EMAIL, "v2")
    assert registradas == 3                                   # la revocada no
    estados = {str(f["id_persona"]): f["estado"] for f in db.todas(
        conn_boveda, "select id_persona, estado from preferencia_canal where canal = 'email'")}
    assert estados[ids[1]] == "revocada"
    # WhatsApp exige celular: solo la que lo tiene.
    assert preferencias.otorgar_a_varios(conn_boveda, ids, preferencias.WHATSAPP, "v2") == 1


# ════════════════════════════════════════════════════════════════════
#  R-AUD.2 · Todo o nada, y un reintento no duplica
# ════════════════════════════════════════════════════════════════════

def test_un_fallo_a_mitad_no_deja_participaciones_ni_registro(ctx, actor, monkeypatch):
    ids = _personas(ctx.boveda, 50)
    encuesta = _encuesta(ctx, actor)
    original = db.ejecutar

    def falla_al_registrar(conn, sql, params=()):
        if "insert into encuesta_audiencia_agregado" in sql:
            raise psycopg.errors.QueryCanceled("canceling statement due to statement timeout")
        return original(conn, sql, params)

    monkeypatch.setattr(db, "ejecutar", falla_al_registrar)
    with pytest.raises(psycopg.errors.QueryCanceled):
        _agregar(ctx, actor, encuesta["id"], _cuerpo(ids))
    monkeypatch.undo()
    # Ya se habían insertado las participaciones: el savepoint las deshizo.
    assert _cuantas(ctx.boveda, "participacion", encuesta["id"]) == 0
    assert _cuantas(ctx.boveda, "encuesta_audiencia_agregado", encuesta["id"]) == 0
    # La encuesta sigue en borrador: tampoco pasó a «en campo».
    assert encuestas.obtener(ctx.boveda, encuesta["id"])["estado"] == "borrador"


def test_un_reintento_del_mismo_paso_no_duplica_el_registro(ctx, actor):
    ids = _personas(ctx.boveda, 30)
    encuesta = _encuesta(ctx, actor)
    _, primero = _agregar(ctx, actor, encuesta["id"], _cuerpo(ids))
    _, reintento = _agregar(ctx, actor, encuesta["id"], _cuerpo(ids))
    assert primero["agregadas"] == 30 and reintento["agregadas"] == 30
    assert reintento["ya_registrado"] is True
    assert _cuantas(ctx.boveda, "encuesta_audiencia_agregado", encuesta["id"]) == 1
    # Otra semilla es otro paso: se registra (y no suma a nadie nuevo).
    _, otro = _agregar(ctx, actor, encuesta["id"], _cuerpo(ids, semilla="s2"))
    assert otro["excluidas"]["ya_estaban"] == 30
    assert _cuantas(ctx.boveda, "encuesta_audiencia_agregado", encuesta["id"]) == 2


# ════════════════════════════════════════════════════════════════════
#  R-AUD.3 · En segundo plano si es grande
# ════════════════════════════════════════════════════════════════════

def test_por_encima_del_umbral_corre_en_segundo_plano_todo_o_nada(ctx, actor, monkeypatch):
    monkeypatch.setenv("AUDIENCIA_DIFERIDA_DESDE", "100")
    ids = _personas(ctx.boveda, 150)
    encuesta = _encuesta(ctx, actor)
    status, salida = _agregar(ctx, actor, encuesta["id"], _cuerpo(ids))
    assert status == 202 and salida["diferido"] is True
    trabajo = salida["trabajo"]
    assert (trabajo["estado"], trabajo["personas"]) == ("encolado", 150)
    assert ctx.encolador_audiencia.encoladas == [(trabajo["id"], 0)]
    assert _cuantas(ctx.boveda, "participacion", encuesta["id"]) == 0   # todavía no

    # Mientras corre, el mismo pedido devuelve el mismo trabajo; otro, 409.
    _, mismo = _agregar(ctx, actor, encuesta["id"], _cuerpo(ids))
    assert mismo["trabajo"]["id"] == trabajo["id"]
    with pytest.raises(Conflicto):
        _agregar(ctx, actor, encuesta["id"], _cuerpo(ids, semilla="otra"))
    ctx.boveda.rollback()

    assert encuestas.procesar_trabajo_de_audiencia(ctx.boveda, trabajo["id"]) == \
        {"estado": "terminado"}
    _, leido = ruteo.despachar(
        "GET", f"/encuestas/{encuesta['id']}/audiencia/trabajos/{trabajo['id']}", None, {},
        actor("analista"), ctx)
    assert leido["estado"] == "terminado" and leido["resultado"]["agregadas"] == 150
    assert _cuantas(ctx.boveda, "participacion", encuesta["id"]) == 150
    assert _cuantas(ctx.boveda, "encuesta_audiencia_agregado", encuesta["id"]) == 1
    # Repetir la tarea (Cloud Tasks reintenta) no hace nada.
    assert encuestas.procesar_trabajo_de_audiencia(ctx.boveda, trabajo["id"]) == \
        {"estado": "descartada"}
    # Y pedirlo de nuevo devuelve el registro, sin otro trabajo.
    _, otra_vez = _agregar(ctx, actor, encuesta["id"], _cuerpo(ids))
    assert otra_vez["ya_registrado"] is True and "diferido" not in otra_vez


def test_un_trabajo_que_falla_no_deja_a_nadie(ctx, actor, monkeypatch):
    monkeypatch.setenv("AUDIENCIA_DIFERIDA_DESDE", "10")
    ids = _personas(ctx.boveda, 20)
    encuesta = _encuesta(ctx, actor)
    _, salida = _agregar(ctx, actor, encuesta["id"], _cuerpo(ids))
    original = db.ejecutar

    def falla(conn, sql, params=()):
        if "insert into encuesta_audiencia_agregado" in sql:
            raise RuntimeError("se cayó a mitad")
        return original(conn, sql, params)

    monkeypatch.setattr(db, "ejecutar", falla)
    assert encuestas.procesar_trabajo_de_audiencia(ctx.boveda, salida["trabajo"]["id"]) == \
        {"estado": "fallido"}
    monkeypatch.undo()
    fila = db.una(ctx.boveda, "select estado, error from audiencia_trabajo")
    assert fila["estado"] == "fallido" and "se cayó a mitad" in fila["error"]
    assert _cuantas(ctx.boveda, "participacion", encuesta["id"]) == 0


# ════════════════════════════════════════════════════════════════════
#  R-AUD.4 · Las conexiones
# ════════════════════════════════════════════════════════════════════

def test_cada_conexion_nace_con_sus_tiempos_y_su_nombre(dsn_boveda):
    with db.conectar(dsn_boveda, "bóveda", perfil="api") as conn:
        valores = db.una(conn, """select current_setting('statement_timeout') as sentencia,
                                         current_setting('idle_in_transaction_session_timeout') as quieta,
                                         current_setting('application_name') as nombre""")
    assert valores == {"sentencia": "50s", "quieta": "3min", "nombre": "paneles-api"}
    with db.conectar(dsn_boveda, "bóveda", perfil="tarea") as conn:
        assert db.una(conn, "select current_setting('statement_timeout') as s")["s"] == "10min"
    # Los scripts: sin límite de sentencia, pero sí de conexión.
    assert db.opciones_de_conexion()["connect_timeout"] == 10
    assert "options" not in db.opciones_de_conexion()


def test_las_conexiones_de_paneles_se_ven_en_pg_stat_activity(dsn_boveda):
    """Lo que se mira en producción para verificar el tope."""
    with db.conectar(dsn_boveda, perfil="api") as a, db.conectar(dsn_boveda, perfil="tarea"):
        filas = db.todas(a, """select application_name, count(*)::int as n
                                 from pg_stat_activity where application_name like 'paneles-%%'
                                group by 1 order by 1""")
    assert {f["application_name"]: f["n"] for f in filas} == {"paneles-api": 1,
                                                              "paneles-tarea": 1}


def test_una_sentencia_que_se_pasa_del_tiempo_vuelve_como_503_comprensible(
        dsn_boveda, monkeypatch):
    monkeypatch.setenv("DB_TIEMPO_SENTENCIA_S", "1")
    with db.conectar(dsn_boveda, perfil="api") as conn:
        with pytest.raises(psycopg.errors.QueryCanceled) as error:
            db.una(conn, "select pg_sleep(3)")
    status, cuerpo = db.traducir_error(error.value)
    assert status == 503 and cuerpo["error"] == "tiempo_agotado"
    assert "sin guardar nada" in cuerpo["mensaje"]


def test_sin_conexiones_libres_es_un_503_con_su_mensaje():
    error = psycopg.OperationalError(
        'connection failed: FATAL:  remaining connection slots are reserved for roles '
        'with the SUPERUSER attribute')
    status, cuerpo = db.traducir_error(error)
    assert status == 503 and cuerpo["error"] == "base_ocupada"
    assert "ocupada" in cuerpo["mensaje"] and "SUPERUSER" not in cuerpo["mensaje"]
    assert db.traducir_error(ValueError("otra cosa")) is None


def test_lo_que_paneles_puede_abrir_a_la_vez_no_pasa_del_tope(monkeypatch):
    p = conexiones.presupuesto()
    assert p["total"] <= p["tope"] == 16
    assert p["por_funcion"] == {"api": 9, "whatsappwebhook": 2, "procesaringesta": 3,
                                "procesarconsulta": 2}
    # Subir la concurrencia sin bajar otra cosa se nota.
    monkeypatch.setenv("API_CONCURRENCIA", "8")
    assert conexiones.presupuesto()["total"] > conexiones.TOPE_PANELES
    # Y main.py despliega con esos números, no con otros.
    main = (RAIZ / "functions" / "main.py").read_text(encoding="utf-8")
    for fragmento in ('max_instances=PRESUPUESTO["api_max_instancias"]',
                      'concurrency=PRESUPUESTO["api_concurrencia"]',
                      'max_instances=PRESUPUESTO["webhook_max_instancias"]',
                      'TAREAS_EN_PARALELO = PRESUPUESTO["tareas_en_paralelo"]',
                      'CONSULTA_TAREAS_EN_PARALELO = PRESUPUESTO["consulta_tareas_en_paralelo"]'):
        assert fragmento in main, fragmento
    # Toda función abre la base con su perfil.
    assert "contexto.abrir(cfg) as" not in main
    assert main.count('perfil="api"') == 2 and main.count('perfil="tarea"') >= 4


def test_el_contexto_pasa_el_perfil_al_store_semantico(dsn_boveda, dsn_semantica):
    class Cfg:
        dsn_boveda = None
        dsn_semantica = None

    cfg = Cfg()
    cfg.dsn_boveda, cfg.dsn_semantica = dsn_boveda, dsn_semantica
    with contexto.abrir(cfg, perfil="api") as ctx:
        assert db.una(ctx.boveda, "select current_setting('application_name') as n")["n"] \
            == "paneles-api"
        assert db.una(ctx.semantica, "select current_setting('statement_timeout') as s")["s"] \
            == "50s"
