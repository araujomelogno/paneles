"""SPEC_consultas_y_seguimiento_de_mensajes (D102 a D105), contra Postgres de
verdad y con un Meta de mentira.

* R-SEG.1 — la convocatoria se filtra por el estado del **último** envío de un
  mensaje, con selección múltiple, y las opciones opuestas nunca devuelven lo
  mismo (el error que abrió la spec).
* R-SEG.2 — la vista por envío: lanzamientos, destinatarios, motivos de Meta
  en palabras, celular enmascarado según el rol y exportación auditada.
* R-SEG.3 — el envío a una persona de la convocatoria, con las mismas reglas.
* R-SEG.4 — el envío de prueba: ni persona, ni participación, ni `envio`, y un
  tope diario.
* P1 — los números sin WhatsApp se marcan y quedan afuera de los envíos.
* R-CON.3 — la composición del resultado de una consulta: segmento, muestra
  y diferencia, en la bóveda.
"""

import csv
import io

import pytest

from panel_api import (
    bandeja_whatsapp, consultas, db, encuestas, lista_negra, mensajes, paneles, personas,
    preferencias, ruteo,
)
from panel_api.errores import Conflicto, DatosInvalidos, NoEncontrado, SinPermiso

from conftest import consentimientos
from test_convocatoria_y_mensajes import (  # noqa: F401 — fixtures
    URL, _mensaje, _procesar, meta, ola,
)


def _envio(ctx, actor, encuesta_id, mensaje_id, cuerpo, rol="operaciones"):
    return ruteo.despachar("POST", f"/encuestas/{encuesta_id}/mensajes/{mensaje_id}/envio",
                           cuerpo, {}, actor(rol), ctx)


def _enviar(ctx, actor, encuesta_id, mensaje_id, publico="no_enviado", **extra):
    status, salida = _envio(ctx, actor, encuesta_id, mensaje_id,
                            {"publico": publico, **extra})
    assert status == 202, salida
    _procesar(ctx)
    return salida


def _estado_meta(conn, id_meta, estado, codigo=None, titulo="Message undeliverable"):
    """Lo que hace el webhook con un `statuses` de Meta."""
    crudo = {"id": id_meta, "status": estado, "timestamp": "1763400200"}
    if codigo:
        crudo["errors"] = [{"code": codigo, "title": titulo}]
    bandeja_whatsapp._guardar_estado(conn, crudo)
    conn.commit()


def _wamid(conn, mensaje_id, id_persona):
    return db.una(conn, """select id_mensaje_meta from envio where encuesta_mensaje_id = %s
                            and id_persona = %s order by id desc limit 1""",
                  (mensaje_id, id_persona))["id_mensaje_meta"]


def _pagina(ctx, actor, encuesta_id, rol="analista", **consulta):
    _, salida = ruteo.despachar("GET", f"/encuestas/{encuesta_id}/participacion", None,
                                {k: v for k, v in consulta.items() if v is not None},
                                actor(rol), ctx)
    return salida


@pytest.fixture
def campo(ctx, actor, ola, meta):
    """La ola en campo con su invitación enviada a los diez y una historia de
    estados variada: 0 leído, 1 entregado, 2 enviado, 3 fallido sin WhatsApp,
    4 enviado y después un reenvío fallido, 5 fallido y después recibido, y
    6..9 sin ningún envío."""
    encuesta, ids = ola["encuesta"], ola["ids"]
    encuestas.cambiar_estado(ctx.boveda, encuesta["id"], "en_campo")
    ctx.boveda.commit()
    mensaje = _mensaje(ctx, actor, encuesta["id"])
    # Primer lanzamiento: a los seis primeros (los demás, sin WhatsApp aún).
    for i in ids[6:]:
        preferencias.revocar(ctx.boveda, i, preferencias.WHATSAPP)
    ctx.boveda.commit()
    meta.rechazar = {preferencias.normalizar_celular(
        db.una(ctx.boveda, "select celular from persona where id_persona = %s",
               (ids[5],))["celular"])}
    _enviar(ctx, actor, encuesta["id"], mensaje["id"], "todos")
    _estado_meta(ctx.boveda, _wamid(ctx.boveda, mensaje["id"], ids[0]), "read")
    _estado_meta(ctx.boveda, _wamid(ctx.boveda, mensaje["id"], ids[1]), "delivered")
    _estado_meta(ctx.boveda, _wamid(ctx.boveda, mensaje["id"], ids[3]), "failed",
                 codigo=131026)
    # Segundo lanzamiento: individual a 4 (falla) y a 5 (ahora sí sale).
    meta.rechazar = {preferencias.normalizar_celular(
        db.una(ctx.boveda, "select celular from persona where id_persona = %s",
               (ids[4],))["celular"])}
    _enviar(ctx, actor, encuesta["id"], mensaje["id"], "individual", id_persona=ids[4],
            confirmar_reenvio=True)
    meta.rechazar = set()
    _enviar(ctx, actor, encuesta["id"], mensaje["id"], "individual", id_persona=ids[5])
    return {**ola, "mensaje": mensaje}


# ════════════════════════════════════════════════════════════════════
#  R-SEG.1 · La convocatoria se filtra por el estado del mensaje
# ════════════════════════════════════════════════════════════════════

def test_las_opciones_opuestas_nunca_devuelven_lo_mismo(ctx, actor, campo):
    """El error que abrió la spec: «lo recibió» y «no lo recibió» devolvían lo
    mismo. Ahora son complementarias, por `recibio` y por estado."""
    encuesta_id, mensaje_id = campo["encuesta"]["id"], campo["mensaje"]["id"]
    ids = lambda salida: {i["id_persona"] for i in salida["items"]}  # noqa: E731
    si = _pagina(ctx, actor, encuesta_id, mensaje_id=mensaje_id, recibio="si")
    no = _pagina(ctx, actor, encuesta_id, mensaje_id=mensaje_id, recibio="no")
    assert si["total"] + no["total"] == 10
    assert ids(si) and ids(no) and not ids(si) & ids(no)
    todos = list(mensajes.ESTADOS_DE_SEGUIMIENTO)
    for estado in todos:
        uno = _pagina(ctx, actor, encuesta_id, mensaje_id=mensaje_id, estado_mensaje=estado)
        resto = _pagina(ctx, actor, encuesta_id, mensaje_id=mensaje_id,
                        estado_mensaje=",".join(e for e in todos if e != estado))
        assert uno["total"] + resto["total"] == 10, estado
        assert not ids(uno) & ids(resto), estado


def test_cada_estado_cuenta_el_ultimo_envio(ctx, actor, campo):
    encuesta_id, mensaje_id, ids = (campo["encuesta"]["id"], campo["mensaje"]["id"],
                                    campo["ids"])

    def quienes(estados):
        salida = _pagina(ctx, actor, encuesta_id, mensaje_id=mensaje_id,
                         estado_mensaje=estados)
        return {i["id_persona"] for i in salida["items"]}

    assert quienes("leido") == {ids[0]}
    assert quienes("entregado") == {ids[1]}
    # 5 falló primero y después le llegó: cuenta lo último.
    assert quienes("enviado") == {ids[2], ids[5]}
    # 4 lo había recibido, pero su último envío falló.
    assert quienes("fallido") == {ids[3], ids[4]}
    assert quienes("no_enviado") == set(ids[6:])
    assert quienes("leido,entregado") == {ids[0], ids[1]}


def test_la_fila_trae_el_estado_y_el_motivo_del_fallido(ctx, actor, campo):
    encuesta_id, mensaje_id, ids = (campo["encuesta"]["id"], campo["mensaje"]["id"],
                                    campo["ids"])
    salida = _pagina(ctx, actor, encuesta_id, mensaje_id=mensaje_id,
                     estado_mensaje="fallido")
    por_id = {i["id_persona"]: i["estado_mensaje"] for i in salida["items"]}
    assert por_id[ids[3]]["etiqueta"] == "Con error"
    assert por_id[ids[3]]["motivo"] == "131026"
    assert "no tiene WhatsApp" in por_id[ids[3]]["motivo_etiqueta"]
    # Sin código de Meta: el texto tal como llegó.
    assert por_id[ids[4]]["motivo"] == mensajes.MOTIVO_SIN_CODIGO
    assert por_id[ids[4]]["envios"] == 2
    sin = _pagina(ctx, actor, encuesta_id, mensaje_id=mensaje_id, estado_mensaje="no_enviado")
    assert all(i["estado_mensaje"]["estado"] == "no_enviado" for i in sin["items"])


def test_un_estado_desconocido_o_sin_mensaje_es_un_error(ctx, actor, campo):
    encuesta_id = campo["encuesta"]["id"]
    with pytest.raises(DatosInvalidos):
        _pagina(ctx, actor, encuesta_id, mensaje_id=campo["mensaje"]["id"],
                estado_mensaje="perdido")
    with pytest.raises(DatosInvalidos):
        _pagina(ctx, actor, encuesta_id, estado_mensaje="leido")
    with pytest.raises(DatosInvalidos):
        _pagina(ctx, actor, encuesta_id, mensaje_id=campo["mensaje"]["id"], recibio="tal vez")


def test_los_mensajes_traen_cuantos_hay_en_cada_estado(ctx, actor, campo):
    _, salida = ruteo.despachar("GET", f"/encuestas/{campo['encuesta']['id']}/mensajes",
                                None, {}, actor("analista"), ctx)
    por_estado = salida["items"][0]["por_estado"]
    assert por_estado == {"leido": 1, "entregado": 1, "enviado": 2, "fallido": 2}


# ════════════════════════════════════════════════════════════════════
#  R-SEG.2 · La vista por envío
# ════════════════════════════════════════════════════════════════════

def _lanzamientos(ctx, actor, campo, rol="analista"):
    _, salida = ruteo.despachar(
        "GET", f"/encuestas/{campo['encuesta']['id']}/mensajes/{campo['mensaje']['id']}"
               "/lanzamientos", None, {}, actor(rol), ctx)
    return salida["items"]


def _destinatarios(ctx, actor, campo, trabajo_id, rol="analista", **consulta):
    _, salida = ruteo.despachar(
        "GET", f"/encuestas/{campo['encuesta']['id']}/mensajes/{campo['mensaje']['id']}"
               f"/lanzamientos/{trabajo_id}", None, consulta, actor(rol), ctx)
    return salida


def test_cada_lanzamiento_con_quien_publico_y_contadores(ctx, actor, campo):
    lanzados = _lanzamientos(ctx, actor, campo)
    assert len(lanzados) == 3
    primero = lanzados[-1]
    assert primero["publico"] == "todos" and not primero["individual"]
    assert primero["lanzado_por"] == "operaciones@equipos.com.uy"
    assert primero["destinatarios"] == 6
    assert primero["por_estado"] == {"enviado": 2, "entregado": 1, "leido": 1,
                                     "fallido": 2}
    assert all(lanzado["individual"] for lanzado in lanzados[:2])
    assert lanzados[0]["publico_etiqueta"] == "Una persona"


def test_los_destinatarios_con_motivo_agrupado_y_celular_segun_rol(ctx, actor, campo):
    trabajo = _lanzamientos(ctx, actor, campo)[-1]["trabajo_id"]
    analista = _destinatarios(ctx, actor, campo, trabajo)
    assert analista["total"] == 6
    assert not analista["celular_completo"]
    assert all("••••" in i["celular"] for i in analista["items"])
    operaciones = _destinatarios(ctx, actor, campo, trabajo, rol="operaciones")
    assert all(i["celular"].startswith("+598") and "•" not in i["celular"]
               for i in operaciones["items"])
    motivos = {g["motivo"]: g for g in analista["fallidos_por_motivo"]}
    assert motivos["131026"]["etiqueta"].startswith("El número no tiene WhatsApp")
    assert sum(g["personas"] for g in motivos.values()) == 2
    fallidos = _destinatarios(ctx, actor, campo, trabajo, estado="fallido")
    assert fallidos["total"] == 2 and all(i["motivo_etiqueta"] for i in fallidos["items"])
    buscado = _destinatarios(ctx, actor, campo, trabajo, buscar="Persona3 ")
    assert [i["nombre"] for i in buscado["items"]] == ["Persona3 Apellido"]
    por_numero = _destinatarios(ctx, actor, campo, trabajo, buscar="0000003")
    assert por_numero["total"] == 1


def test_exportar_queda_registrado_y_es_de_quien_envia(ctx, actor, campo):
    trabajo = _lanzamientos(ctx, actor, campo)[-1]["trabajo_id"]
    camino = (f"/encuestas/{campo['encuesta']['id']}/mensajes/{campo['mensaje']['id']}"
              f"/lanzamientos/{trabajo}/csv")
    with pytest.raises(SinPermiso):
        ruteo.despachar("POST", camino, {}, {}, actor("analista"), ctx)
    _, salida = ruteo.despachar("POST", camino, {"estado": ["fallido"]}, {},
                                actor("operaciones"), ctx)
    filas = list(csv.DictReader(io.StringIO(salida["csv"])))
    assert len(filas) == 2 and all(f["estado"] == "Con error" for f in filas)
    registro = db.una(ctx.boveda, "select * from envio_exportacion")
    assert registro["filas"] == 2 and registro["celular_completo"] is True
    assert registro["actor_email"] == "operaciones@equipos.com.uy"
    assert registro["filtro"]["estados"] == ["fallido"]


def test_un_lanzamiento_de_otro_mensaje_no_se_lee(ctx, actor, campo):
    otro = _mensaje(ctx, actor, campo["encuesta"]["id"], nombre="Recordatorio")
    trabajo = _lanzamientos(ctx, actor, campo)[-1]["trabajo_id"]
    with pytest.raises(NoEncontrado):
        ruteo.despachar("GET", f"/encuestas/{campo['encuesta']['id']}/mensajes/{otro['id']}"
                               f"/lanzamientos/{trabajo}", None, {}, actor("analista"), ctx)


# ════════════════════════════════════════════════════════════════════
#  R-SEG.3 · Enviar a una persona de la convocatoria
# ════════════════════════════════════════════════════════════════════

def test_el_envio_individual_avisa_si_ya_lo_recibio_y_pide_confirmar(ctx, actor, campo):
    encuesta_id, mensaje_id, ids = (campo["encuesta"]["id"], campo["mensaje"]["id"],
                                    campo["ids"])
    status, previa = _envio(ctx, actor, encuesta_id, mensaje_id,
                            {"publico": "individual", "id_persona": ids[0],
                             "solo_revisar": True})
    assert status == 200 and previa["recibiran"] == 1
    assert previa["ya_recibio"]["estado"] == "leido"
    assert "confirmarlo" in previa["avisos"][0]
    with pytest.raises(Conflicto) as error:
        _envio(ctx, actor, encuesta_id, mensaje_id,
               {"publico": "individual", "id_persona": ids[0]})
    assert error.value.detalle["motivo"] == "ya_recibio"
    antes = db.una(ctx.boveda, "select count(*)::int as n from envio")["n"]
    _enviar(ctx, actor, encuesta_id, mensaje_id, "individual", id_persona=ids[0],
            confirmar_reenvio=True)
    assert db.una(ctx.boveda, "select count(*)::int as n from envio")["n"] == antes + 1
    plan = db.una(ctx.boveda, """select plan from ingesta_trabajo
                                  order by id desc limit 1""")["plan"]
    assert plan["individual"] is True and plan["publico"] == "individual"


def test_el_envio_individual_aplica_las_mismas_reglas(ctx, actor, campo):
    encuesta_id, mensaje_id, ids = (campo["encuesta"]["id"], campo["mensaje"]["id"],
                                    campo["ids"])
    # Ya respondió: la lista negra no le cancela la participación, y aun así
    # no se le escribe.
    db.ejecutar(ctx.boveda, """update participacion set respondio = true
                                where encuesta_id = %s and id_persona = %s""",
                (encuesta_id, ids[2]))
    lista_negra.agregar(ctx.boveda, ids[2], "calidad_respuestas", "al azar")
    ctx.boveda.commit()
    _, previa = _envio(ctx, actor, encuesta_id, mensaje_id,
                       {"publico": "individual", "id_persona": ids[2], "solo_revisar": True})
    assert previa["recibiran"] == 0 and not previa["puede_enviar"]
    assert "lista negra" in " ".join(previa["motivos"]).lower()
    # Sin la preferencia de WhatsApp, tampoco.
    _, previa = _envio(ctx, actor, encuesta_id, mensaje_id,
                       {"publico": "individual", "id_persona": ids[7], "solo_revisar": True})
    assert previa["excluidos"] == {"sin_preferencia_whatsapp": 1}
    # Quien no está en la convocatoria no es «una persona de la convocatoria».
    externo = str(personas.alta(ctx.boveda, {
        "persona": {"documento": "7-7", "nombre": "Externa", "celular": "099777777"},
        "consentimientos": consentimientos("contacto_participacion")})["id_persona"])
    with pytest.raises(NoEncontrado):
        _envio(ctx, actor, encuesta_id, mensaje_id,
               {"publico": "individual", "id_persona": externo, "solo_revisar": True})
    with pytest.raises(SinPermiso):
        _envio(ctx, actor, encuesta_id, mensaje_id,
               {"publico": "individual", "id_persona": ids[1]}, rol="analista")


# ════════════════════════════════════════════════════════════════════
#  R-SEG.4 · Enviar a un número de prueba
# ════════════════════════════════════════════════════════════════════

def _prueba(ctx, actor, campo, celular="099 123 456", rol="operaciones", **extra):
    return ruteo.despachar(
        "POST", f"/encuestas/{campo['encuesta']['id']}/mensajes/{campo['mensaje']['id']}"
                "/pruebas", {"celular": celular, **extra}, {}, actor(rol), ctx)


def test_la_prueba_no_crea_persona_ni_cuenta_y_el_boton_no_lleva_un_id(ctx, actor, campo,
                                                                        meta):
    cuantos = {t: db.una(ctx.boveda, f"select count(*)::int as n from {t}")["n"]
               for t in ("persona", "participacion", "envio")}
    status, salida = _prueba(ctx, actor, campo, nombre="Germán")
    assert status == 201 and salida["estado"] == "aceptado"
    assert salida["celular"] == "+598099123456" or salida["celular"].startswith("+598")
    for tabla, antes in cuantos.items():
        assert db.una(ctx.boveda, f"select count(*)::int as n from {tabla}")["n"] == antes
    enviado = meta.enviados[-1]
    componentes = enviado["template"]["components"]
    boton = next(c for c in componentes if c["type"] == "button")
    assert boton["parameters"][0]["text"] == mensajes.VALOR_DE_PRUEBA
    cuerpo = next(c for c in componentes if c["type"] == "body")
    assert cuerpo["parameters"][0]["text"] == "Germán"
    assert all(boton["parameters"][0]["text"] != i for i in campo["ids"])
    _, listado = ruteo.despachar("GET", f"/encuestas/{campo['encuesta']['id']}/mensajes",
                                 None, {}, actor("analista"), ctx)
    assert listado["items"][0]["recibieron"] == 5     # sin la prueba


def test_la_prueba_tiene_tope_diario(ctx, actor, campo, monkeypatch):
    monkeypatch.setenv("MENSAJE_PRUEBAS_POR_DIA", "2")
    _prueba(ctx, actor, campo)
    _, segunda = _prueba(ctx, actor, campo)
    assert segunda["restantes_hoy"] == 0
    with pytest.raises(Conflicto) as error:
        _prueba(ctx, actor, campo)
    assert error.value.detalle["motivo"] == "tope_de_pruebas"
    _, listado = ruteo.despachar(
        "GET", f"/encuestas/{campo['encuesta']['id']}/mensajes/{campo['mensaje']['id']}"
               "/pruebas", None, {}, actor("analista"), ctx)
    assert len(listado["items"]) == 2 and listado["restantes_hoy"] == 0


def test_la_prueba_fallida_se_registra_y_el_webhook_la_actualiza(ctx, actor, campo, meta):
    meta.rechazar = {"+59899555555"}
    _, fallida = _prueba(ctx, actor, campo, celular="099555555")
    assert fallida["estado"] == "fallido" and fallida["error"]
    _, buena = _prueba(ctx, actor, campo)
    id_meta = db.una(ctx.boveda, "select id_mensaje_meta from envio_prueba where id = %s",
                     (buena["id"],))["id_mensaje_meta"]
    _estado_meta(ctx.boveda, id_meta, "delivered")
    assert db.una(ctx.boveda, "select estado from envio_prueba where id = %s",
                  (buena["id"],))["estado"] == "entregado"


def test_la_prueba_valida_numero_canal_y_permiso(ctx, actor, campo):
    with pytest.raises(DatosInvalidos):
        _prueba(ctx, actor, campo, celular="12")
    with pytest.raises(SinPermiso):
        _prueba(ctx, actor, campo, rol="analista")
    correo = _mensaje(ctx, actor, campo["encuesta"]["id"], nombre="Por correo", canal="correo",
                      asunto="Hola {nombre}", cuerpo="Respondé: {enlace}")
    with pytest.raises(DatosInvalidos):
        ruteo.despachar("POST", f"/encuestas/{campo['encuesta']['id']}/mensajes/"
                                f"{correo['id']}/pruebas", {"celular": "099123456"}, {},
                        actor("operaciones"), ctx)


# ════════════════════════════════════════════════════════════════════
#  P1 · Números sin WhatsApp
# ════════════════════════════════════════════════════════════════════

def test_un_numero_sin_whatsapp_queda_afuera_hasta_que_cambia(ctx, actor, campo):
    encuesta_id, mensaje_id, ids = (campo["encuesta"]["id"], campo["mensaje"]["id"],
                                    campo["ids"])
    _, previa = _envio(ctx, actor, encuesta_id, mensaje_id,
                       {"publico": "todos", "solo_revisar": True})
    assert previa["excluidos"]["sin_whatsapp"] == 1
    assert previa["etiquetas"]["sin_whatsapp"]
    # La ficha lo dice, sin el número.
    _, ficha = ruteo.despachar("GET", f"/panelistas/{ids[3]}", None, {}, actor("admin"), ctx)
    assert ficha["sin_whatsapp"]["detectado_en"]
    assert "celular" not in ficha["sin_whatsapp"]
    # Cambió de número: la marca era del anterior.
    db.ejecutar(ctx.boveda, "update persona set celular = '099888111' where id_persona = %s",
                (ids[3],))
    ctx.boveda.commit()
    _, previa = _envio(ctx, actor, encuesta_id, mensaje_id,
                       {"publico": "todos", "solo_revisar": True})
    assert "sin_whatsapp" not in previa["excluidos"]


def test_una_entrega_posterior_borra_la_marca(ctx, actor, campo):
    ids = campo["ids"]
    assert mensajes.numeros_sin_whatsapp(ctx.boveda, ids) == {ids[3]}
    envio = db.una(ctx.boveda, """insert into envio (encuesta_mensaje_id, id_persona, canal,
                                       estado, id_mensaje_meta)
                                  values (%s, %s, 'whatsapp', 'aceptado', 'wamid.tarde')
                                  returning id""", (campo["mensaje"]["id"], ids[3]))
    assert envio
    _estado_meta(ctx.boveda, "wamid.tarde", "delivered")
    assert mensajes.numeros_sin_whatsapp(ctx.boveda, ids) == set()


def test_el_codigo_de_meta_se_guarda_tambien_al_enviar(ctx, actor, campo, meta):
    class Rechazo(Conflicto):
        pass

    encuesta_id, mensaje_id, ids = (campo["encuesta"]["id"], campo["mensaje"]["id"],
                                    campo["ids"])
    original = meta.__call__

    def con_codigo(url, datos=None, token=None, metodo=None):
        if url.endswith("/messages"):
            raise Rechazo("(#131049) Not delivered", {"status": 400,
                                                      "meta": {"code": 131049}})
        return original(url, datos, token, metodo)

    from panel_api import whatsapp

    whatsapp_pedir = whatsapp._pedir
    try:
        whatsapp._pedir = con_codigo
        _enviar(ctx, actor, encuesta_id, mensaje_id, "individual", id_persona=ids[2],
                confirmar_reenvio=True)
    finally:
        whatsapp._pedir = whatsapp_pedir
    fila = db.una(ctx.boveda, """select estado, error_codigo from envio
                                  where id_persona = %s order by id desc limit 1""", (ids[2],))
    assert fila["estado"] == "fallido" and fila["error_codigo"] == "131049"


# ════════════════════════════════════════════════════════════════════
#  R-CON.3 · La composición del resultado de una consulta
# ════════════════════════════════════════════════════════════════════

@pytest.fixture
def poblacion(conn_boveda):
    """Cuarenta personas: 30 de Montevideo y 10 de Canelones, mitad F."""
    ids = []
    for n in range(40):
        ids.append(str(personas.alta(conn_boveda, {
            "persona": {"documento": f"5-{n}", "nombre": f"Gente {n}",
                        "sexo": "F" if n % 2 else "M",
                        "localidad": "Montevideo" if n < 30 else "Canelones",
                        "fecha_nacimiento": f"{1950 + n}-05-01"},
            "consentimientos": consentimientos("contacto_participacion")})["id_persona"]))
    conn_boveda.commit()
    return ids


def _composicion(ctx, actor, cuerpo):
    _, salida = ruteo.despachar("POST", "/consultas/composicion", cuerpo, {},
                                actor("analista"), ctx)
    return salida


def test_segmento_muestra_y_diferencia_de_una_demografica(ctx_solo_boveda, actor, poblacion):
    """Sin criterios semánticos: el segmento, la muestra sorteada con la
    semilla del resultado y la diferencia. Sin tocar el store semántico
    (`ctx_solo_boveda` explota si alguien lo abre)."""
    ctx = ctx_solo_boveda
    definicion = {"criterios": [{"tipo": "demografico", "dimension": "sexo",
                                 "operador": "in", "valor": ["F", "M"]}],
                  "limite": 8, "semilla": "abc123"}
    _, resultado = ruteo.despachar("POST", "/consultas", definicion, {}, actor("analista"), ctx)
    salida = _composicion(ctx, actor, {"definicion": definicion,
                                       "dimensiones": ["localidad", "sexo"], "umbral_pp": 5})
    assert salida["segmento"] == 40 and salida["muestra"] == 8
    localidad = next(d for d in salida["comparacion"] if d["dimension"] == "localidad")
    por_categoria = {c["categoria"]: c for c in localidad["categorias"]}
    assert por_categoria["Montevideo"]["segmento"] == 30
    assert por_categoria["Montevideo"]["proporcion_segmento"] == 0.75
    assert sum(c["muestra"] for c in localidad["categorias"]) == 8
    # La muestra es la misma gente que el resultado.
    de_la_muestra = consultas.sortear(poblacion, "abc123")[:8]
    montevideanos = sum(1 for i in de_la_muestra if poblacion.index(i) < 30)
    assert por_categoria["Montevideo"]["muestra"] == montevideanos
    assert {i["id_persona"] for i in resultado["items"]} == set(de_la_muestra)
    esperado = round((montevideanos / 8 - 0.75) * 100, 1)
    assert por_categoria["Montevideo"]["diferencia_pp"] == esperado
    assert por_categoria["Montevideo"]["se_aparta"] == (abs(esperado) > 5)


def test_otra_semilla_cambia_la_muestra_no_el_segmento(ctx_solo_boveda, actor, poblacion):
    base = {"criterios": [{"tipo": "demografico", "dimension": "localidad",
                           "operador": "eq", "valor": "Montevideo"}], "limite": 5}
    una = _composicion(ctx_solo_boveda, actor, {"definicion": {**base, "semilla": "uno"},
                                                "dimensiones": ["sexo"]})
    otra = _composicion(ctx_solo_boveda, actor, {"definicion": {**base, "semilla": "otra"},
                                                 "dimensiones": ["sexo"]})
    assert una["segmento"] == otra["segmento"] == 30
    sexo = lambda s: {c["categoria"]: c["muestra"]  # noqa: E731
                      for c in s["comparacion"][0]["categorias"]}
    assert sum(sexo(una).values()) == sum(sexo(otra).values()) == 5
    # Con un umbral más chico, se marcan más categorías (o las mismas).
    estricta = _composicion(ctx_solo_boveda, actor, {"definicion": {**base, "semilla": "uno"},
                                                     "dimensiones": ["sexo"], "umbral_pp": 0.1})
    assert estricta["se_apartan"] >= una["se_apartan"]


def test_una_semantica_es_la_composicion_del_resultado(ctx_solo_boveda, actor, poblacion):
    salida = _composicion(ctx_solo_boveda, actor, {"ids_persona": poblacion[28:34],
                                                   "dimensiones": ["localidad"]})
    assert salida["miembros"] == 6
    categorias = {c["categoria"]: c["observados"]
                  for c in salida["dimensiones"][0]["categorias"]}
    assert categorias == {"Montevideo": 2, "Canelones": 4}
    with pytest.raises(DatosInvalidos):
        _composicion(ctx_solo_boveda, actor, {"definicion": {
            "criterios": [{"tipo": "semantico", "texto": "le gusta el fernet"}]}})


def test_sin_semilla_no_hay_muestra(ctx_solo_boveda, actor, poblacion):
    with pytest.raises(DatosInvalidos):
        _composicion(ctx_solo_boveda, actor, {"definicion": {
            "criterios": [{"tipo": "demografico", "dimension": "sexo", "valor": "F"}]}})


# ════════════════════════════════════════════════════════════════════
#  R-CON.1 · Cómo se armó la audiencia, en palabras
# ════════════════════════════════════════════════════════════════════

from panel_api import descripcion_consulta  # noqa: E402


def test_la_definicion_se_cuenta_en_palabras(conn_boveda):
    salida = descripcion_consulta.describir(conn_boveda, {"criterios": [
        {"tipo": "demografico", "dimension": "localidad", "operador": "in",
         "valor": ["Montevideo", "Canelones"]},
        {"tipo": "demografico", "dimension": "tramo_etario", "operador": "eq", "valor": "18-24"},
        {"tipo": "demografico", "dimension": "sexo", "operador": "not_in", "valor": ["F", "X"]},
        {"tipo": "demografico", "dimension": "edad", "operador": "gte", "valor": 30},
        {"tipo": "semantico", "texto": "toma mate"},
    ]})
    textos = [c["texto"] for c in salida["criterios"]]
    assert textos[0] == "Localidad es alguno de: Montevideo, Canelones"
    assert textos[1] == "Tramo etario es 18-24"
    assert textos[2].startswith("Sexo no es ninguno de: ")
    assert textos[3] == "Edad es desde 30"
    assert "toma mate" in textos[4]
    assert salida["vigente"] and " · " in salida["texto"]


def test_lo_que_ya_no_existe_se_muestra_como_se_guardo_y_se_marca(conn_boveda):
    salida = descripcion_consulta.describir(conn_boveda, {"panel_id": 999, "criterios": [
        {"tipo": "demografico", "dimension": "nse", "operador": "eq", "valor": "alto"},
        {"tipo": "demografico", "dimension": "localidad", "operador": "eq", "valor": "Atlántida"},
        {"tipo": "demografico", "dimension": "encuesta", "operador": "not_in", "valor": 4242,
         "relacion": "audiencia"},
        {"tipo": "demografico", "dimension": "tematica", "operador": "eq", "valor": 777},
    ]})
    assert not salida["vigente"]
    nse, atlantida, encuesta, tematica = salida["criterios"]
    assert not nse["vigente"] and "nse" in nse["motivo"] and "alto" in nse["texto"]
    assert not atlantida["vigente"] and "Atlántida" in atlantida["texto"]
    assert not encuesta["vigente"] and "4242" in encuesta["texto"]
    assert not tematica["vigente"]
    assert not salida["panel"]["vigente"]


def test_los_pasos_de_audiencia_traen_su_descripcion(ctx, actor, ola):
    db.ejecutar(ctx.boveda, """insert into encuesta_audiencia_agregado
                                 (encuesta_id, via, modo, semilla, definicion, pedidas,
                                  en_la_seleccion, agregadas, excluidas, huella)
                               values (%s, 'agregar_desde_consulta', 'aleatorio', 'abc',
                                       %s::jsonb, 2, 2, 0, '{}'::jsonb, 'h1')""",
                (ola["encuesta"]["id"], '{"criterios": [{"tipo": "demografico", '
                 '"dimension": "sexo", "operador": "in", "valor": ["F", "M"]}]}'))
    ctx.boveda.commit()
    _, salida = ruteo.despachar("GET", f"/encuestas/{ola['encuesta']['id']}/audiencia",
                                None, {}, actor("analista"), ctx)
    [paso] = salida["items"]
    assert paso["descripcion"]["criterios"][0]["texto"].startswith("Sexo es alguno de: ")
    assert paso["descripcion"]["vigente"]
