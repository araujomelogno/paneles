"""PEDIDO «Envíos de mensajes trabados y error en la vista previa» (D101),
contra Postgres de verdad y con un Meta de mentira.

Definition of Done del pedido:

* La vista previa de un mensaje con un envío activo responde 200 con
  `envio_en_curso`, sin 500 (R-ENV.1).
* Un trabajo cuyos lotes agotan los reintentos queda cerrado «terminado con
  errores», no activo (R-ENV.2).
* Un trabajo sin progreso por más del plazo se muestra trabado, con
  «reanudar» y «cerrar»; reanudar no le repite el mensaje a nadie con un
  registro en `envio`; y cerrar o reanudar queda registrado.
"""

import collections
import pathlib

import pytest

from panel_api import db, diferida, mensajes
from panel_api.errores import Conflicto, SinPermiso

from test_convocatoria_y_mensajes import (  # noqa: F401
    _envio, _mensaje, meta, ola,
)

RAIZ = pathlib.Path(__file__).resolve().parents[2]


@pytest.fixture
def lotes_de_tres(monkeypatch):
    """Diez destinatarios en cuatro lotes (0..3): 3, 3, 3 y 1."""
    monkeypatch.setattr(mensajes, "MENSAJES_POR_LOTE", 3)


def _lanzar(ctx, actor, ola):
    mensaje = _mensaje(ctx, actor, ola["encuesta"]["id"])
    status, salida = _envio(ctx, actor, ola["encuesta"]["id"], mensaje["id"], "todos")
    assert status == 202
    return mensaje, salida["trabajo_id"]


def _procesar(ctx, trabajo_id, indices, **kwargs):
    return [diferida.procesar_lote(ctx.boveda, ctx.semantica, trabajo_id, i,
                                   proveedor=ctx.embeddings, **kwargs) for i in indices]


def _envejecer(conn, trabajo_id, minutos=40):
    """Lo que hace el tiempo: nadie tocó el trabajo en `minutos`."""
    db.ejecutar(conn, """update ingesta_lote set actualizado_en = now() - make_interval(mins => %s)
                          where trabajo_id = %s""", (minutos, trabajo_id))
    db.ejecutar(conn, """update ingesta_trabajo set creado_en = now() - make_interval(mins => %s)
                          where id = %s""", (minutos, trabajo_id))
    conn.commit()


def _estado_de_lotes(conn, trabajo_id):
    return {f["indice"]: f["estado"] for f in db.todas(
        conn, "select indice, estado from ingesta_lote where trabajo_id = %s", (trabajo_id,))}


# ════════════════════════════════════════════════════════════════════
#  R-ENV.1 · La vista previa con un envío en curso
# ════════════════════════════════════════════════════════════════════

def test_la_vista_previa_con_un_envio_activo_responde_200(ctx, actor, meta, ola):
    mensaje, trabajo_id = _lanzar(ctx, actor, ola)
    status, previa = _envio(ctx, actor, ola["encuesta"]["id"], mensaje["id"], "todos",
                            solo_revisar=True)
    assert status == 200
    assert previa["envio_en_curso"]["trabajo_id"] == trabajo_id
    assert previa["envio_en_curso"]["estado"] == "encolada"
    assert previa["envio_en_curso"]["trabado"] is False


def test_nadie_lee_el_trabajo_activo_por_id():
    """`trabajo_activo` devuelve `trabajo_id`. Ningún lector puede pedirle
    `["id"]`: así fue el 500."""
    for archivo in (RAIZ / "functions" / "panel_api").glob("*.py"):
        texto = archivo.read_text(encoding="utf-8")
        if "trabajo_activo(" in texto:
            assert 'activo["id"]' not in texto, archivo.name


# ════════════════════════════════════════════════════════════════════
#  R-ENV.2 · Un trabajo no queda activo para siempre
# ════════════════════════════════════════════════════════════════════

def test_el_lote_que_agota_los_reintentos_cierra_el_trabajo(ctx, actor, meta, ola,
                                                           lotes_de_tres, monkeypatch):
    _, trabajo_id = _lanzar(ctx, actor, ola)
    _procesar(ctx, trabajo_id, [0, 1, 3])
    original = mensajes.procesar_lote

    def sin_conexion(*args, **kwargs):
        raise ConnectionError("remaining connection slots are reserved")

    monkeypatch.setattr(mensajes, "procesar_lote", sin_conexion)
    # Mientras le queden reintentos, se propaga (Cloud Tasks reintenta) y el
    # trabajo... se cierra igual si no queda nada en curso: queda fallido el lote.
    with pytest.raises(ConnectionError):
        _procesar(ctx, trabajo_id, [2], reintento=1)
    # El último: no se propaga, y el trabajo queda cerrado con errores.
    salida = _procesar(ctx, trabajo_id, [2], reintento=4, ultimo_intento=True)[0]
    monkeypatch.setattr(mensajes, "procesar_lote", original)
    assert salida["estado"] == "fallido" and salida["agoto_reintentos"] is True
    estado = diferida.estado(ctx.boveda, trabajo_id)
    assert estado["estado"] == "terminada_con_errores" and estado["terminal"]
    assert "agotó los reintentos" in estado["fallidos"][0]["error"]
    # Ya no es el activo del mensaje.
    assert diferida.trabajo_activo(ctx.boveda, "mensaje", estado["destino"]["id"]) is None


def test_un_reintento_retoma_el_lote_que_quedo_a_mitad(ctx, actor, meta, ola, lotes_de_tres):
    _, trabajo_id = _lanzar(ctx, actor, ola)
    # La función murió con el lote 0 tomado.
    db.ejecutar(ctx.boveda, """update ingesta_lote set estado = 'procesando'
                                where trabajo_id = %s and indice = 0""", (trabajo_id,))
    ctx.boveda.commit()
    # Una entrega duplicada (no es reintento) no lo toca...
    assert _procesar(ctx, trabajo_id, [0])[0]["estado"] == "ya_tomado"
    # ...el reintento de Cloud Tasks sí.
    assert _procesar(ctx, trabajo_id, [0], reintento=1)[0]["estado"] == "ok"


def _trabar(ctx, actor, ola, meta):
    """El caso del trabajo 40: dos lotes enviados, uno a mitad (dos de sus
    tres personas ya recibieron) y uno que nadie tomó."""
    mensaje, trabajo_id = _lanzar(ctx, actor, ola)
    _procesar(ctx, trabajo_id, [0, 1])
    plan = db.una(ctx.boveda, "select plan from ingesta_trabajo where id = %s",
                  (trabajo_id,))["plan"]
    del_lote_2 = db.una(ctx.boveda, """select filas from ingesta_lote
                                        where trabajo_id = %s and indice = 2""",
                        (trabajo_id,))["filas"]
    mensajes.procesar_lote(ctx.boveda, plan, del_lote_2[:2], trabajo_id=trabajo_id)
    db.ejecutar(ctx.boveda, """update ingesta_lote set estado = 'procesando'
                                where trabajo_id = %s and indice = 2""", (trabajo_id,))
    ctx.boveda.commit()
    ctx.encolador.encoladas.clear()
    _envejecer(ctx.boveda, trabajo_id)
    return mensaje, trabajo_id


def test_sin_progreso_se_muestra_trabado_con_sus_acciones(ctx, actor, meta, ola,
                                                         lotes_de_tres):
    mensaje, trabajo_id = _lanzar(ctx, actor, ola)
    assert diferida.estado(ctx.boveda, trabajo_id)["trabado"] is False
    with pytest.raises(Conflicto) as no_trabado:
        diferida.cerrar_trabado(ctx.boveda, trabajo_id)
    assert no_trabado.value.detalle["motivo"] == "no_trabado"

    _envejecer(ctx.boveda, trabajo_id)
    estado = diferida.estado(ctx.boveda, trabajo_id)
    assert estado["trabado"] is True and estado["minutos_sin_progreso"] >= 40
    assert estado["acciones_trabado"] == ["reanudar", "cerrar"]
    # La vista previa lo dice también.
    _, previa = _envio(ctx, actor, ola["encuesta"]["id"], mensaje["id"], "todos",
                       solo_revisar=True)
    assert previa["envio_en_curso"]["trabado"] is True


def test_reanudar_no_le_repite_el_mensaje_a_nadie(ctx, actor, meta, ola, lotes_de_tres):
    _, trabajo_id = _trabar(ctx, actor, ola, meta)
    assert len(meta.enviados) == 8                       # 3 + 3 + 2 de un lote a mitad
    status, salida = ctx_despachar(ctx, actor, f"/ingestas/{trabajo_id}/trabado/reanudar")
    assert status == 200 and salida["reencolados"] == [2, 3]
    assert salida["trabado"] is False                    # reanudar cuenta como progreso
    assert sorted(i for _, i in ctx.encolador.encoladas) == [2, 3]
    _procesar(ctx, trabajo_id, [2, 3])
    # Diez destinatarios, diez mensajes: nadie recibió dos.
    destinos = collections.Counter(e["to"] for e in meta.enviados)
    assert len(meta.enviados) == 10 and set(destinos.values()) == {1}
    assert diferida.estado(ctx.boveda, trabajo_id)["estado"] == "terminada"
    intervencion = diferida.intervenciones(ctx.boveda, trabajo_id)[0]
    assert intervencion["accion"] == "reanudar" and intervencion["lotes"] == [2, 3]
    assert intervencion["actor_email"] == "operaciones@equipos.com.uy"
    assert intervencion["estado_anterior"] in ("encolada", "procesando")


def test_cerrar_lo_deja_terminado_con_errores_y_libera_el_mensaje(ctx, actor, meta, ola,
                                                                 lotes_de_tres):
    mensaje, trabajo_id = _trabar(ctx, actor, ola, meta)
    status, salida = ctx_despachar(ctx, actor, f"/ingestas/{trabajo_id}/trabado/cerrar")
    assert status == 200 and salida["estado"] == "terminada_con_errores"
    assert _estado_de_lotes(ctx.boveda, trabajo_id) == {0: "ok", 1: "ok", 2: "fallido",
                                                        3: "fallido"}
    assert "Cerrado a mano" in salida["fallidos"][0]["error"]
    assert salida["intervenciones"][0]["accion"] == "cerrar"
    # El mensaje ya no está bloqueado: «No enviado aún» son los dos que faltan.
    _, previa = _envio(ctx, actor, ola["encuesta"]["id"], mensaje["id"], "no_enviado",
                       solo_revisar=True)
    assert previa["envio_en_curso"] is None and previa["recibiran"] == 2


def test_intervenir_un_envio_es_de_quien_envia(ctx, actor, meta, ola, lotes_de_tres):
    _, trabajo_id = _trabar(ctx, actor, ola, meta)
    with pytest.raises(SinPermiso):
        ctx_despachar(ctx, actor, f"/ingestas/{trabajo_id}/trabado/cerrar", rol="analista")
    with pytest.raises(SinPermiso):
        ctx_despachar(ctx, actor, f"/ingestas/{trabajo_id}/trabado/reanudar", rol="dpo")


def test_la_tarea_lee_su_numero_de_reintento():
    main = (RAIZ / "functions" / "main.py").read_text(encoding="utf-8")
    assert "X-CloudTasks-TaskRetryCount" in main
    assert "ultimo_intento=reintento >= TAREAS_REINTENTOS - 1" in main


def ctx_despachar(ctx, actor, camino, rol="operaciones"):
    from panel_api import ruteo

    return ruteo.despachar("POST", camino, {}, {}, actor(rol), ctx)
