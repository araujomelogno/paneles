"""D110 — La columna que identifica no llega al store semántico.

Desde la carga mixta (D93) la confirmación congela el plan con
`columna_id = "__id_persona"`, la columna que agrega el reconocimiento. El
despivote saltea **esa**, así que la columna original del archivo —el celular,
el correo— pasaba a ser una más: si venía en `preguntas` sin marcarse como
demográfica, se embebía («Celular del panelista → 099 123 451»). La revisión
decía lo contrario, porque miraba la columna original. Lo mismo con la del ID
de respuesta.

Corre contra Postgres de verdad y por la ruta, con los lotes procesados: lo
que se comprueba es lo que quedó escrito, no lo que dice el resumen.
"""

import importlib.util
import json
import os
import pathlib
import sys

import pytest

from panel_api import db, diferida, encuestas, ingesta, personas, ruteo

from conftest import consentimientos

RAIZ = pathlib.Path(__file__).resolve().parents[2]
CELULARES = {"Ana": "099 123 451", "Beto": "099 123 452"}
RESPUESTAS = {"Ana": "RID-7781", "Beto": "RID-7782"}


def _pregunta(codigo, texto, tipo="abierta", opciones=None):
    return {"codigo": codigo, "texto": texto, "tipo": tipo, "opciones": opciones or {}}


# Lo que mandaba la pantalla con un `.sav` si se elegía otra columna
# identificadora después de cargarlo: todas las variables, también las dos que
# identifican.
PREGUNTAS = [
    _pregunta("CEL", "Celular del panelista"),
    _pregunta("RID", "Número de entrevista"),
    _pregunta("P1", "¿Qué bebida consume?", "cerrada", {"1": "Fernet", "2": "Whisky"}),
    _pregunta("P2", "¿Por qué?"),
]
FILAS = [{"CEL": CELULARES[n], "RID": RESPUESTAS[n], "P1": "1", "P2": f"Porque sí, dice {i}"}
         for i, n in enumerate(CELULARES)]


@pytest.fixture
def carga(ctx, actor):
    for nombre, celular in CELULARES.items():
        personas.alta(ctx.boveda, {
            "persona": {"nombre": nombre, "celular": celular},
            "consentimientos": consentimientos("contacto_participacion", "uso_semantico")})
    encuesta = encuestas.crear(ctx.boveda, None, "Estudio telefónico",
                               tipo=encuestas.INDEPENDIENTE, origen="manual")
    ctx.boveda.commit()
    _, nueva = ruteo.despachar(
        "POST", f"/encuestas/{encuesta['id']}/cargas",
        {"nombre": "Ola 1", "tipo_datos_origen": "encuesta", "modo_relevamiento": "telefonico"},
        {}, actor("admin"), ctx)
    return nueva


def _pedir(ctx, actor, carga, solo_revisar=False, **cambios):
    cuerpo = {"filas": [dict(f) for f in FILAS], "columna_id": "CEL",
              "tipo_identificador": "celular", "columna_respuesta": "RID",
              "preguntas": PREGUNTAS, "demograficas": {},
              "proponer_tematicas": False, **cambios}
    if solo_revisar:
        cuerpo["solo_revisar"] = True
    return ruteo.despachar("POST", f"/cargas/{carga['id']}/ingesta", cuerpo, {},
                           actor("admin"), ctx)


def _procesar(ctx):
    pendientes = list(ctx.encolador.encoladas)
    ctx.encolador.encoladas.clear()
    return [diferida.procesar_lote(ctx.boveda, ctx.semantica, t, i, proveedor=ctx.embeddings)
            for t, i in pendientes]


def _lo_escrito(conn):
    """Todo el texto que quedó del lado semántico: lo vigente, el historial
    por carga y los textos con vector propio."""
    return [f["t"] for f in db.todas(
        conn, """select texto_embebido as t from respuesta
                 union all select valor_texto from respuesta
                 union all select texto_embebido from unidad_evidencia""")]


def _codigos(conn):
    return {f["codigo"] for f in db.todas(conn, "select codigo from pregunta")}


def _con_valores(textos, valores):
    return [t for t in textos if any(v in (t or "") for v in valores)]


# ════════════════════════════════════════════════════════════════════
#  Lo que se escribe
# ════════════════════════════════════════════════════════════════════

def test_ni_el_identificador_ni_el_id_de_respuesta_se_embeben(ctx, actor, carga):
    status, _ = _pedir(ctx, actor, carga)
    assert status == 202
    assert all(r["estado"] == "ok" for r in _procesar(ctx))

    escrito = _lo_escrito(ctx.semantica)
    assert _con_valores(escrito, CELULARES.values()) == []
    assert _con_valores(escrito, RESPUESTAS.values()) == []
    # Tampoco queda la pregunta, y lo que sí es del estudio entró entero.
    assert _codigos(ctx.semantica) == {"P1", "P2"}
    assert db.una(ctx.semantica, "select count(*)::int as n from respuesta")["n"] == 4


def test_la_revision_dice_lo_que_la_confirmacion_hace(ctx, actor, carga):
    _, revision = _pedir(ctx, actor, carga, solo_revisar=True)
    dice = {v["codigo"] for v in revision["al_store_semantico"]["variables"]}
    motivos = {e["codigo"]: e["motivo"] for e in revision["excluidas"]}
    # Las dos figuran como excluidas, con el motivo de cada una: «no se
    # declaró en la lista» sería falso.
    assert "identifica al respondente" in motivos["CEL"]
    assert "ID de respuesta" in motivos["RID"]

    _pedir(ctx, actor, carga)
    _procesar(ctx)
    assert dice == _codigos(ctx.semantica) == {"P1", "P2"}


def test_una_identificadora_marcada_va_a_la_boveda_como_siempre(ctx, actor, carga):
    """No regresión: marcada como «Celular» ya no se embebía, y su valor le
    sirve a la ficha y al dedup. No se la saca del plan."""
    _, salida = _pedir(ctx, actor, carga, demograficas={"CEL": "celular"})
    plan = db.una(ctx.boveda, "select plan from ingesta_trabajo where id = %s",
                  (salida["trabajo_id"],))["plan"]
    assert {p["codigo"] for p in plan["preguntas"]} == {"CEL", "P1", "P2"}
    _procesar(ctx)
    assert _codigos(ctx.semantica) == {"P1", "P2"}
    assert _con_valores(_lo_escrito(ctx.semantica), CELULARES.values()) == []
    resumen = diferida.estado(ctx.boveda, salida["trabajo_id"])["resumen"]
    assert resumen["excluidas_por_demografica"] == ["CEL"]


def test_un_plan_congelado_antes_del_arreglo_tampoco_la_embebe(ctx, actor, carga):
    """Lo encolado, detenido o fallido al desplegar se procesa con el plan que
    ya tenía: la corrección de la ruta no lo alcanza."""
    _, salida = _pedir(ctx, actor, carga)
    db.ejecutar(ctx.boveda,
                "update ingesta_trabajo set plan = jsonb_set(plan, '{preguntas}', %s::jsonb) "
                " where id = %s", (json.dumps(PREGUNTAS), salida["trabajo_id"]))
    ctx.boveda.commit()
    assert all(r["estado"] == "ok" for r in _procesar(ctx))
    assert _codigos(ctx.semantica) == {"P1", "P2"}
    assert _con_valores(_lo_escrito(ctx.semantica),
                        [*CELULARES.values(), *RESPUESTAS.values()]) == []


def test_un_archivo_que_solo_trae_identificadoras_lo_dice(ctx, actor, carga):
    """Sacarlas puede dejar la lista vacía. No es un error a mitad de camino:
    la carga entra sin respuestas y el resumen lo explica."""
    status, salida = _pedir(ctx, actor, carga, preguntas=PREGUNTAS[:2])
    assert status == 202
    assert all(r["estado"] == "ok" for r in _procesar(ctx))
    assert _lo_escrito(ctx.semantica) == []
    assert diferida.estado(ctx.boveda, salida["trabajo_id"])["resumen"][
        "respuestas_escritas"] == 0


# ════════════════════════════════════════════════════════════════════
#  Lo ya cargado: encontrarlo y limpiarlo
# ════════════════════════════════════════════════════════════════════

@pytest.fixture
def revisar():
    spec = importlib.util.spec_from_file_location(
        "revisar_columna_identificadora",
        RAIZ / "scripts" / "revisar_columna_identificadora.py")
    modulo = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(modulo)
    return modulo


@pytest.fixture
def carga_afectada(ctx, actor, carga, monkeypatch):
    """Una carga hecha con el código de antes: sin ninguna de las barreras."""
    with monkeypatch.context() as m:
        m.setattr(ingesta, "sin_identificadoras",
                  lambda preguntas, *_: list(preguntas or []))
        _pedir(ctx, actor, carga)
        assert all(r["estado"] == "ok" for r in _procesar(ctx))
    assert _con_valores(_lo_escrito(ctx.semantica), CELULARES.values())
    return carga


def test_el_script_encuentra_lo_afectado_sin_mostrar_valores(
        ctx, carga_afectada, revisar, capsys):
    assert revisar.informar(ctx.boveda, ctx.semantica) == 1
    salida = capsys.readouterr().out
    assert "columna CEL (celular)" in salida
    assert "columna RID (ID de respuesta)" in salida
    assert salida.count("quedan 2 respuestas y 2 filas de historial") == 2
    assert f"carga {carga_afectada['id']} «Ola 1»" in salida
    assert _con_valores([salida], [*CELULARES.values(), *RESPUESTAS.values()]) == []


def test_una_carga_sana_no_aparece(ctx, actor, carga, revisar, capsys):
    _pedir(ctx, actor, carga, demograficas={"CEL": "celular"})
    _procesar(ctx)
    assert revisar.informar(ctx.boveda, ctx.semantica) == 0
    assert "Con el problema en el plan" not in capsys.readouterr().out


def test_se_limpia_con_el_reproceso_y_el_script_lo_comprueba(
        ctx, actor, carga_afectada, revisar, capsys):
    """El paso a paso del documento de despliegue: excluir la variable borra
    sus respuestas, su historial y su vector, y no toca al resto."""
    encuesta_id = carga_afectada["encuesta_id"]
    status, _ = ruteo.despachar(
        "POST", f"/encuestas/{encuesta_id}/reproceso",
        {"preguntas": [{"codigo": "CEL", "excluir": True},
                       {"codigo": "RID", "excluir": True}]},
        {}, actor("admin"), ctx)
    assert status == 202
    assert all(r["estado"] == "ok" for r in _procesar(ctx))

    escrito = _lo_escrito(ctx.semantica)
    assert _con_valores(escrito, [*CELULARES.values(), *RESPUESTAS.values()]) == []
    assert db.una(ctx.semantica, "select count(*)::int as n from respuesta")["n"] == 4
    # Ya no queda nada, y el trabajo del reproceso —cuyo plan tiene otra
    # forma— no rompe la consulta.
    assert revisar.informar(ctx.boveda, ctx.semantica) == 0
    assert "nada escrito hoy: 2" in capsys.readouterr().out


def test_el_script_no_puede_escribir_y_sin_las_bases_no_dice_que_esta_limpio(
        revisar, monkeypatch, capsys):
    monkeypatch.setattr(sys, "argv", ["revisar_columna_identificadora.py"])
    vistas = []
    monkeypatch.setattr(revisar, "informar", lambda *conns: vistas.extend(
        db.una(c, "show transaction_read_only")["transaction_read_only"] for c in conns) or 0)
    monkeypatch.setenv("DSN_BOVEDA", os.environ["DSN_BOVEDA"])
    assert revisar.main() == 0 and vistas == ["on", "on"]

    monkeypatch.setenv("DSN_SEMANTICA", "postgresql://nadie@localhost:1/nada")
    assert revisar.main() == 2
    monkeypatch.delenv("DSN_SEMANTICA")
    assert revisar.main() == 2
    assert "Falta DSN_SEMANTICA" in capsys.readouterr().out
