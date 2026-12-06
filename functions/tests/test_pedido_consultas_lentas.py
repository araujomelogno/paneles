"""PEDIDO «Consultas, composición y agregar audiencia tardan demasiado»
(D106), contra Postgres de verdad.

Definition of Done del pedido, del lado del servidor:

* La consulta demográfica no recorre `f_atributo_persona` por persona: cada
  sentencia del segmento, de la página y de la composición la lee **una**
  vez (R-LEN.2). Es lo que la hacía tardar 10 s con 5.000 personas.
* La ejecución guarda su segmento, en el orden del sorteo; la composición y
  agregar audiencia lo usan sin recalcularlo (R-LEN.3, R-LEN.5). Vencido o
  ajeno a esa definición, se recalcula una vez y se avisa.
* Cada uno de los tres pedidos deja sus tiempos por etapa en el log, sin
  ids ni contenido (R-LEN.1).
"""

import datetime as dt
import json
import re

import pytest

from panel_api import (
    composicion, consultas, db, demografia, encuestas, personas, ruteo, segmento_guardado,
)

from conftest import consentimientos


@pytest.fixture
def poblacion(conn_boveda):
    """Cuarenta personas: 30 de Montevideo y 10 de Canelones, mitad F."""
    ids = []
    for n in range(40):
        ids.append(str(personas.alta(conn_boveda, {
            "persona": {"documento": f"7-{n}", "nombre": f"Lenta {n}",
                        "email": f"lenta{n}@ej.uy",
                        "sexo": "F" if n % 2 else "M",
                        "localidad": "Montevideo" if n < 30 else "Canelones",
                        "fecha_nacimiento": f"{1950 + n}-05-01"},
            "consentimientos": consentimientos("contacto_participacion")})["id_persona"]))
    conn_boveda.commit()
    return ids


DEFINICION = {"criterios": [{"tipo": "demografico", "dimension": "localidad",
                             "operador": "eq", "valor": "Montevideo"}],
              "limite": 5}


def _consultar(ctx, actor, definicion=DEFINICION):
    _, resultado = ruteo.despachar("POST", "/consultas", dict(definicion), {},
                                   actor("analista"), ctx)
    return resultado


def _composicion(ctx, actor, cuerpo):
    _, salida = ruteo.despachar("POST", "/consultas/composicion", cuerpo, {},
                                actor("analista"), ctx)
    return salida


def _del_resultado(resultado):
    """La definición que la pantalla vuelve a mandar: la de la consulta, con
    la semilla del resultado."""
    return {**DEFINICION, "semilla": resultado["seleccion"]["semilla"]}


def _encuesta(ctx, actor):
    _, encuesta = ruteo.despachar("POST", "/encuestas", {
        "nombre": "Desde la consulta", "tipo": "independiente", "fecha_campo": "2026-12-01"},
        {}, actor("admin"), ctx)
    return encuesta


def _sin_recalcular(monkeypatch):
    """Que nadie vuelva a evaluar el segmento: si alguien lo hace, falla."""
    def prohibido(*args, **kwargs):
        raise AssertionError("se recalculó el segmento en lugar de usar el guardado")
    monkeypatch.setattr(demografia, "ids_ordenados", prohibido)
    monkeypatch.setattr(demografia, "ids_del_segmento", prohibido)


# ════════════════════════════════════════════════════════════════════
#  R-LEN.2 — la función una vez por sentencia
# ════════════════════════════════════════════════════════════════════

def _recorridos_de_la_funcion(plan):
    """Las `Actual Loops` de cada Function Scan de `f_atributo_persona`."""
    vueltas = []

    def recorrer(nodo):
        if nodo.get("Node Type") == "Function Scan" and \
                nodo.get("Function Name") == "f_atributo_persona":
            vueltas.append(nodo["Actual Loops"])
        for hijo in nodo.get("Plans", []):
            recorrer(hijo)

    recorrer(plan[0]["Plan"])
    return vueltas


@pytest.fixture
def planes(monkeypatch):
    """Explica (con `analyze`) toda sentencia que lea `f_atributo_persona`,
    directamente o por `v_demografia`, y guarda cuántas veces la recorrió."""
    vistos = []
    originales = {"todas": db.todas, "una": db.una}

    def envolver(nombre):
        def envoltura(conn, sql, params=()):
            if "f_atributo_persona" in sql or "v_demografia" in sql:
                with conn.cursor() as cur:
                    cur.execute("explain (analyze, format json) " + sql, params)
                    fila = cur.fetchone()
                    plan = fila[0] if not isinstance(fila, dict) else list(fila.values())[0]
                vistos.append((sql, _recorridos_de_la_funcion(plan)))
            return originales[nombre](conn, sql, params)
        return envoltura

    monkeypatch.setattr(db, "todas", envolver("todas"))
    monkeypatch.setattr(db, "una", envolver("una"))
    return vistos


def test_ninguna_sentencia_recorre_la_funcion_por_persona(ctx_solo_boveda, actor, poblacion,
                                                          planes):
    criterios = [
        {"tipo": "demografico", "dimension": "localidad", "operador": "in",
         "valor": ["Montevideo", "Canelones"]},
        {"tipo": "demografico", "dimension": "sexo", "operador": "ne", "valor": "X"},
        {"tipo": "demografico", "dimension": "tramo_etario", "operador": "not_in",
         "valor": ["<18"]},
    ]
    resultado = _consultar(ctx_solo_boveda, actor, {"criterios": criterios, "limite": 5})
    assert resultado["total"] == 40
    _composicion(ctx_solo_boveda, actor, {
        "definicion": {"criterios": criterios, "limite": 5,
                       "semilla": resultado["seleccion"]["semilla"]},
        "ejecucion_id": resultado["diagnostico"]["ejecucion_id"],
        "dimensiones": ["sexo", "localidad", "tramo_etario"], "cruce": "sexo,localidad"})
    _composicion(ctx_solo_boveda, actor, {"ids_persona": poblacion[:5],
                                          "dimensiones": ["sexo", "localidad"],
                                          "cruce": "sexo,localidad"})
    assert len(planes) >= 5, "no se vieron las sentencias del segmento y la composición"
    for sql, vueltas in planes:
        assert vueltas and all(v == 1 for v in vueltas), (
            f"f_atributo_persona se recorrió {vueltas} veces en:\n{sql}")


def test_los_operadores_negativos_siguen_exigiendo_tener_el_dato(conn_boveda, poblacion):
    """`ne` y `not_in` van adentro: quien no tiene el atributo no es «de otra
    categoría». La pasada única tiene que decir lo mismo que el `exists`."""
    sin_localidad = str(personas.alta(conn_boveda, {
        "persona": {"documento": "7-sin", "nombre": "Sin localidad", "sexo": "F"},
        "consentimientos": consentimientos("contacto_participacion")})["id_persona"])
    conn_boveda.commit()
    ne = demografia.ids_del_segmento(conn_boveda, [demografia.normalizar_criterio(
        {"tipo": "demografico", "dimension": "localidad", "operador": "ne",
         "valor": "Montevideo"})])
    assert set(ne) == set(poblacion[30:])
    assert sin_localidad not in ne
    # Dos criterios del mismo atributo se combinan con «y», como antes.
    rango = demografia.ids_del_segmento(conn_boveda, [
        demografia.normalizar_criterio({"tipo": "demografico", "dimension": "edad",
                                        "operador": "gte", "valor": 60}),
        demografia.normalizar_criterio({"tipo": "demografico", "dimension": "edad",
                                        "operador": "lt", "valor": 70})])
    hoy = dt.date.today()
    esperadas = {poblacion[n] for n in range(40)
                 if 60 <= hoy.year - (1950 + n) - (1 if (hoy.month, hoy.day) < (5, 1) else 0) < 70}
    assert set(rango) == esperadas


# ════════════════════════════════════════════════════════════════════
#  R-LEN.3 — el segmento se calcula una vez
# ════════════════════════════════════════════════════════════════════

def test_la_ejecucion_guarda_su_segmento_en_el_orden_del_sorteo(ctx_solo_boveda, actor,
                                                                 poblacion, conn_boveda):
    resultado = _consultar(ctx_solo_boveda, actor)
    ejecucion = resultado["diagnostico"]["ejecucion_id"]
    semilla = resultado["seleccion"]["semilla"]
    assert resultado["segmento_guardado"]["guardado"] is True
    guardados = segmento_guardado.ids(conn_boveda, ejecucion)
    assert guardados == consultas.sortear(poblacion[:30], semilla)
    # La página que se ve es el principio de ese mismo orden.
    assert [i["id_persona"] for i in resultado["items"]] == guardados[:5]
    fila = db.una(conn_boveda, """select segmento_total, segmento_vence_en > now() + interval '1 hour'
                                         as dura, definicion from consulta_ejecucion where id = %s""",
                  (ejecucion,))
    assert fila["segmento_total"] == 30 and fila["dura"]
    assert "ids_segmento" not in resultado


def test_la_composicion_usa_el_segmento_guardado(ctx_solo_boveda, actor, poblacion,
                                                 conn_boveda, monkeypatch):
    resultado = _consultar(ctx_solo_boveda, actor)
    # Después de la consulta entra alguien que cumple: lo que se vio no lo tenía.
    personas.alta(conn_boveda, {
        "persona": {"documento": "7-nueva", "nombre": "Llegó después", "sexo": "F",
                    "localidad": "Montevideo"},
        "consentimientos": consentimientos("contacto_participacion")})
    conn_boveda.commit()
    _sin_recalcular(monkeypatch)
    salida = _composicion(ctx_solo_boveda, actor, {
        "definicion": _del_resultado(resultado),
        "ejecucion_id": resultado["diagnostico"]["ejecucion_id"],
        "dimensiones": ["sexo"], "cruce": "sexo,localidad"})
    assert salida["segmento_origen"] == "guardado"
    assert salida["segmento"] == 30 and salida["muestra"] == 5
    assert not any("se volvió a calcular" in a for a in salida["avisos"])
    sexo = {c["categoria"]: c for c in salida["comparacion"][0]["categorias"]}
    assert sexo["F"]["segmento"] == 15
    # La muestra es la página que se vio.
    vistos = {i["id_persona"] for i in resultado["items"]}
    assert sum(c["muestra"] for c in sexo.values()) == len(vistos) == 5
    assert salida["cruce_segmento"]["miembros"] == 30


def test_agregar_audiencia_usa_el_segmento_guardado(ctx_solo_boveda, actor, poblacion,
                                                    conn_boveda, monkeypatch):
    resultado = _consultar(ctx_solo_boveda, actor)
    nueva = str(personas.alta(conn_boveda, {
        "persona": {"documento": "7-nueva", "nombre": "Llegó después", "sexo": "F",
                    "localidad": "Montevideo"},
        "consentimientos": consentimientos("contacto_participacion")})["id_persona"])
    conn_boveda.commit()
    encuesta = _encuesta(ctx_solo_boveda, actor)
    _sin_recalcular(monkeypatch)
    # La pantalla manda el resultado entero: el `ejecucion_id` va en su diagnóstico.
    _, salida = ruteo.despachar("POST", f"/encuestas/{encuesta['id']}/audiencia", {
        "resultado": resultado, "definicion": _del_resultado(resultado),
        "segmento_completo": True}, {}, actor("admin"), ctx_solo_boveda)
    assert salida["en_la_seleccion"] == 30 and salida["agregadas"] == 30
    assert salida["aviso"] is None
    convocados = {str(f["id_persona"]) for f in db.todas(
        conn_boveda, "select id_persona from participacion where encuesta_id = %s",
        (encuesta["id"],))}
    assert convocados == set(poblacion[:30]) and nueva not in convocados


def test_una_cantidad_toma_las_primeras_del_segmento_guardado(ctx_solo_boveda, actor,
                                                              poblacion, conn_boveda,
                                                              monkeypatch):
    resultado = _consultar(ctx_solo_boveda, actor)
    encuesta = _encuesta(ctx_solo_boveda, actor)
    _sin_recalcular(monkeypatch)
    _, salida = ruteo.despachar("POST", f"/encuestas/{encuesta['id']}/audiencia", {
        "resultado": resultado, "definicion": _del_resultado(resultado),
        "ejecucion_id": resultado["diagnostico"]["ejecucion_id"], "cantidad": 7},
        {}, actor("admin"), ctx_solo_boveda)
    primeras = consultas.sortear(poblacion[:30], resultado["seleccion"]["semilla"])[:7]
    convocados = {str(f["id_persona"]) for f in db.todas(
        conn_boveda, "select id_persona from participacion where encuesta_id = %s",
        (encuesta["id"],))}
    assert salida["agregadas"] == 7 and convocados == set(primeras)


def test_vencido_se_recalcula_una_vez_y_avisa(ctx_solo_boveda, actor, poblacion,
                                              conn_boveda, monkeypatch):
    resultado = _consultar(ctx_solo_boveda, actor)
    ejecucion = resultado["diagnostico"]["ejecucion_id"]
    db.ejecutar(conn_boveda, """update consulta_ejecucion
                                   set segmento_vence_en = now() - interval '1 minute'
                                 where id = %s""", (ejecucion,))
    conn_boveda.commit()
    cuerpo = {"definicion": _del_resultado(resultado), "ejecucion_id": ejecucion,
              "dimensiones": ["sexo"]}
    salida = _composicion(ctx_solo_boveda, actor, cuerpo)
    assert salida["segmento_origen"] == "recalculado"
    assert salida["segmento"] == 30
    assert any("hace más de 2 horas" in a for a in salida["avisos"])
    # Quedó guardado otra vez: el siguiente pedido ya no recalcula.
    _sin_recalcular(monkeypatch)
    otra = _composicion(ctx_solo_boveda, actor, cuerpo)
    assert otra["segmento_origen"] == "guardado"
    assert not any("se volvió a calcular" in a for a in otra["avisos"])


def test_el_segmento_de_otra_definicion_no_se_usa(ctx_solo_boveda, actor, poblacion,
                                                  conn_boveda):
    resultado = _consultar(ctx_solo_boveda, actor)
    ejecucion = resultado["diagnostico"]["ejecucion_id"]
    otra = {"criterios": [{"tipo": "demografico", "dimension": "localidad",
                           "operador": "eq", "valor": "Canelones"}],
            "limite": 5, "semilla": resultado["seleccion"]["semilla"]}
    salida = _composicion(ctx_solo_boveda, actor, {
        "definicion": otra, "ejecucion_id": ejecucion, "dimensiones": ["sexo"]})
    assert salida["segmento"] == 10 and salida["segmento_origen"] == "recalculado"
    assert any(a == segmento_guardado.AVISO_SIN_SEGMENTO for a in salida["avisos"])
    # El de la ejecución quedó como estaba.
    assert len(segmento_guardado.ids(conn_boveda, ejecucion)) == 30
    # Sin `ejecucion_id` es el camino de siempre: recalcula y no avisa nada.
    sin = _composicion(ctx_solo_boveda, actor, {"definicion": otra, "dimensiones": ["sexo"]})
    assert sin["segmento"] == 10
    assert segmento_guardado.AVISO_SIN_SEGMENTO not in sin["avisos"]


def test_la_baja_saca_a_la_persona_de_los_segmentos_guardados(ctx_solo_boveda, actor,
                                                              poblacion, conn_boveda):
    from panel_api import bajas

    resultado = _consultar(ctx_solo_boveda, actor)
    ejecucion = resultado["diagnostico"]["ejecucion_id"]
    bajas.retirar(conn_boveda, poblacion[0])
    conn_boveda.commit()
    guardados = segmento_guardado.ids(conn_boveda, ejecucion)
    assert poblacion[0] not in guardados and len(guardados) == 29


def test_guardar_borra_los_vencidos(ctx_solo_boveda, actor, poblacion, conn_boveda):
    vieja = _consultar(ctx_solo_boveda, actor)["diagnostico"]["ejecucion_id"]
    db.ejecutar(conn_boveda, """update consulta_ejecucion
                                   set segmento_vence_en = now() - interval '1 minute'
                                 where id = %s""", (vieja,))
    conn_boveda.commit()
    _consultar(ctx_solo_boveda, actor)
    assert segmento_guardado.ids(conn_boveda, vieja) == []


def test_sin_la_fila_de_la_ejecucion_no_se_guarda_y_no_rompe(conn_boveda, poblacion, capsys):
    assert segmento_guardado.guardar(
        conn_boveda, "00000000-0000-0000-0000-000000000000", poblacion) is False
    assert "[segmento] no se pudo guardar" in capsys.readouterr().out
    # La conexión sigue usable.
    assert db.una(conn_boveda, "select 1 as uno")["uno"] == 1


# ════════════════════════════════════════════════════════════════════
#  R-LEN.1 — los tiempos de cada etapa, en el log
# ════════════════════════════════════════════════════════════════════

UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def _lineas(capsys, pedido):
    salida = capsys.readouterr().out
    lineas = [l for l in salida.splitlines() if l.startswith(f"[tiempos] {pedido} ")]
    for linea in lineas:
        assert not UUID.search(linea), f"un id en la línea de tiempos: {linea}"
        assert "Montevideo" not in linea
    return [json.loads(l.split(" ", 2)[2]) for l in lineas]


def test_los_tres_pedidos_dejan_sus_tiempos_por_etapa(ctx_solo_boveda, actor, poblacion,
                                                      capsys):
    resultado = _consultar(ctx_solo_boveda, actor)
    [consulta] = _lineas(capsys, "consulta")
    assert [e["etapa"] for e in consulta["etapas"]] == [
        "resolver_criterios", "segmento_y_sorteo", "datos_de_la_pagina", "guardar_segmento"]
    assert consulta["personas"] == 30 and consulta["ms_total"] >= 0

    _composicion(ctx_solo_boveda, actor, {
        "definicion": _del_resultado(resultado),
        "ejecucion_id": resultado["diagnostico"]["ejecucion_id"],
        "dimensiones": ["sexo"], "cruce": "sexo,localidad"})
    [comp] = _lineas(capsys, "composicion")
    etapas = [e["etapa"] for e in comp["etapas"]]
    assert {"segmento", "contar", "contar_dimensiones", "cruce"} <= set(etapas)
    assert comp["origen"] == "guardado"

    encuesta = _encuesta(ctx_solo_boveda, actor)
    capsys.readouterr()
    ruteo.despachar("POST", f"/encuestas/{encuesta['id']}/audiencia", {
        "resultado": resultado, "definicion": _del_resultado(resultado),
        "segmento_completo": True}, {}, actor("admin"), ctx_solo_boveda)
    [audiencia] = _lineas(capsys, "audiencia")
    etapas = [e["etapa"] for e in audiencia["etapas"]]
    assert etapas[:2] == ["resolver_criterios", "seleccion"]
    assert {"filtrar_lista_negra", "filtrar_consentimiento", "insertar"} <= set(etapas)
    seleccion = next(e for e in audiencia["etapas"] if e["etapa"] == "seleccion")
    assert seleccion["origen"] == "guardado" and seleccion["personas"] == 30


def test_la_composicion_semantica_no_recalcula_nada(ctx_solo_boveda, actor, poblacion,
                                                    monkeypatch, capsys):
    """R-LEN.6 — sobre los ids mostrados: no evalúa ningún segmento."""
    _sin_recalcular(monkeypatch)
    salida = composicion.composicion_de_consulta(
        ctx_solo_boveda.boveda, ids_persona=poblacion[:10], dimensiones=["sexo"],
        cruce_de=["sexo", "localidad"])
    assert salida["miembros"] == 10
    [linea] = _lineas(capsys, "composicion")
    assert linea["tipo"] == "semantica"
    assert "segmento" not in [e["etapa"] for e in linea["etapas"]]


def test_crear_una_encuesta_desde_la_consulta_tambien_usa_el_guardado(
        ctx_solo_boveda, actor, poblacion, conn_boveda, monkeypatch):
    resultado = _consultar(ctx_solo_boveda, actor)
    _sin_recalcular(monkeypatch)
    salida = encuestas.crear_desde_consulta(
        conn_boveda, "Desde el guardado", resultado, definicion=_del_resultado(resultado),
        segmento_completo=True, fecha_campo="2026-12-01")
    assert salida["audiencia"]["en_el_resultado"] == 30
    assert salida["audiencia"]["aviso"] is None
