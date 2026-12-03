"""SPEC_consultas_y_seguimiento_de_mensajes (D102 a D105), en la pantalla: la
app entera, en modo demo, en Chromium.

* R-SEG.1 — la convocatoria se filtra por el estado del último envío de un
  mensaje, con casillas, y cada fila dice su estado y el motivo si falló.
* P1 — los contadores de Mensajes llevan a la convocatoria filtrada, y la
  ficha avisa del número sin WhatsApp.
* R-SEG.2 — la vista por envío: lanzamientos, destinatarios, motivos y CSV.
* R-SEG.3 — mandarle el mensaje a una persona, confirmando si ya lo tenía.
* R-SEG.4 — la prueba a un número, con su tope del día.
* R-CON.1 — los pasos de la audiencia en palabras y «Revisar consulta».
* R-CON.2 — un criterio categórico con casillas, y «excepto».
* R-CON.3 — la composición del resultado: segmento, muestra y diferencia.
"""

import pytest

sync_api = pytest.importorskip("playwright.sync_api")

from test_modal_de_ingesta_procesando import navegador, servidor_web  # noqa: E402,F401
from test_pantallas_convocatoria_y_mensajes import (  # noqa: E402,F401
    OLA_1, OLA_2, _abrir, _poner_en_campo, pagina,
)


def _filas(pagina):
    return pagina.locator("[data-fila-participacion]")


def _esperar_filas(pagina, n):
    pagina.wait_for_function(
        "(n) => document.querySelectorAll('[data-fila-participacion]').length === n", arg=n)


def _elegir_mensaje(pagina):
    pagina.wait_for_selector("#f-mensaje")
    pagina.select_option("#f-mensaje", label="Invitación")
    pagina.wait_for_selector("[data-estado-mensaje]")


def test_la_convocatoria_se_filtra_por_el_estado_del_mensaje(pagina):
    _abrir(pagina, OLA_1)
    _elegir_mensaje(pagina)
    # Sin tocar los estados: quienes lo recibieron.
    _esperar_filas(pagina, 5)
    assert "Estado del mensaje" in pagina.text_content("#participacion thead")
    for casilla in ("enviado", "entregado", "leido"):
        pagina.uncheck(f'[data-estado-filtro="{casilla}"]')
    pagina.check('[data-estado-filtro="fallido"]')
    _esperar_filas(pagina, 1)
    fila = _filas(pagina).first
    sync_api.expect(fila.locator("[data-estado-mensaje]")).to_contain_text("Con error")
    sync_api.expect(fila.locator('[data-motivo-fallo="131026"]')).to_contain_text(
        "no tiene WhatsApp")
    # «No enviado» es el complemento: nadie aparece en los dos.
    pagina.check('[data-estado-filtro="no_enviado"]')
    pagina.wait_for_selector('[data-estado-mensaje="no_enviado"]')
    pagina.uncheck('[data-estado-filtro="fallido"]')
    pagina.wait_for_function(
        "() => !document.querySelector('[data-estado-mensaje=\"fallido\"]')")
    assert pagina.locator('[data-estado-mensaje="no_enviado"]').count() > 0


def test_los_contadores_llevan_a_la_convocatoria_filtrada(pagina):
    _abrir(pagina, OLA_1)
    fila = pagina.locator("#tabla-mensajes tbody tr", has_text="Invitación")
    fila.locator('[data-contador="fallidos"]').click()
    _esperar_filas(pagina, 1)
    sync_api.expect(pagina.locator('[data-estado-filtro="fallido"]')).to_be_checked()
    sync_api.expect(pagina.locator('[data-estado-filtro="enviado"]')).not_to_be_checked()
    # La ficha de esa persona avisa que su número no tiene WhatsApp.
    _filas(pagina).first.locator("[data-ficha]").click()
    pagina.wait_for_selector("[data-sin-whatsapp]")
    sync_api.expect(pagina.locator("[data-aviso-sin-whatsapp]")).to_contain_text("WhatsApp")


def test_la_vista_por_envio_con_motivos_filtros_y_csv(pagina):
    _abrir(pagina, OLA_1)
    pagina.locator("#tabla-mensajes tbody tr", has_text="Invitación").locator(
        "[data-lanzamientos]").click()
    filas = pagina.locator("#tabla-lanzamientos tbody tr")
    sync_api.expect(filas).to_have_count(1)
    assert "Antes del seguimiento" in filas.first.text_content()
    assert filas.first.locator('[data-cuenta="fallido"]').text_content().strip() == "1"
    filas.first.locator("[data-ver-lanzamiento]").click()
    destinatarios = pagina.locator("#tabla-destinatarios tbody tr")
    sync_api.expect(destinatarios).to_have_count(6)
    sync_api.expect(pagina.locator("[data-fallidos-por-motivo]")).to_contain_text(
        "no tiene WhatsApp")
    pagina.check('[data-estado-destinatario="fallido"]')
    sync_api.expect(destinatarios).to_have_count(1)
    with pagina.expect_download() as descarga:
        pagina.click("[data-csv-destinatarios]")
    assert descarga.value.suggested_filename.endswith(".csv")
    sync_api.expect(pagina.locator("#toast-wrap")).to_contain_text("quedó registrada")
    pagina.click("[data-volver-lanzamientos]")
    sync_api.expect(pagina.locator("#tabla-lanzamientos tbody tr")).to_have_count(1)


def test_mandarle_el_mensaje_a_una_persona_que_ya_lo_tenia_pide_confirmar(pagina):
    _abrir(pagina, OLA_1)
    _poner_en_campo(pagina)
    _elegir_mensaje(pagina)
    _esperar_filas(pagina, 5)
    _filas(pagina).first.locator("[data-enviar-a]").click()
    pagina.wait_for_selector("#individual-previa [data-previa], [data-no-le-llega]")
    boton = pagina.locator(".modal-foot .btn-orange")
    if pagina.locator("[data-no-le-llega]").count():
        pytest.skip("La persona de la semilla no es contactable por WhatsApp en la demo.")
    pagina.wait_for_selector("[data-ya-recibio]")
    assert boton.is_disabled()
    pagina.check("#confirmar-reenvio")
    assert boton.is_enabled()
    boton.click()
    sync_api.expect(pagina.locator("#toast-wrap")).to_contain_text("encolado")
    # El seguimiento termina con su resumen, en un modal: se cierra.
    sync_api.expect(pagina.locator(".modal-box")).to_contain_text("Envío terminado")
    pagina.click(".modal-foot .btn-outline")
    pagina.locator("#tabla-mensajes tbody tr", has_text="Invitación").locator(
        "[data-lanzamientos]").click()
    sync_api.expect(pagina.locator("#tabla-lanzamientos [data-individual]")).to_have_count(1)


def test_la_prueba_a_un_numero_no_cuenta_y_tiene_tope(pagina):
    _abrir(pagina, OLA_1)
    fila = pagina.locator("#tabla-mensajes tbody tr", has_text="Invitación")
    antes = [c.strip() for c in fila.locator("td.num").all_text_contents()]
    fila.locator("[data-prueba-mensaje]").click()
    pagina.wait_for_selector('[data-restantes-hoy="10"]')
    pagina.fill("#prueba-celular", "099 123 456")
    pagina.fill("#prueba-nombre", "Prueba")
    pagina.click(".modal-foot .btn-orange")
    sync_api.expect(pagina.locator("#prueba-alerta")).to_contain_text("Prueba enviada")
    pagina.wait_for_selector('[data-restantes-hoy="9"]')
    sync_api.expect(pagina.locator("#tabla-pruebas tbody tr")).to_have_count(1)
    pagina.click(".modal-foot .btn-outline")
    fila = pagina.locator("#tabla-mensajes tbody tr", has_text="Invitación")
    assert [c.strip() for c in fila.locator("td.num").all_text_contents()] == antes


def test_un_criterio_categorico_con_casillas_y_excepto(pagina):
    pagina.click('[data-pagina="consultas"]')
    pagina.wait_for_selector("#agregar-demografico")
    pagina.click("#agregar-demografico")
    pagina.select_option('.modal-box [name="dimension"]', "localidad")
    assert pagina.locator('.modal-box [data-seccion="libre"]').is_hidden()
    pagina.check('.modal-box [data-categoria][value="Montevideo"]')
    pagina.check('.modal-box [data-categoria][value="Canelones"]')
    # En el orden del catálogo, no en el del clic.
    sync_api.expect(pagina.locator("#resumen-categorias")).to_have_text(
        "Es alguno de: Canelones, Montevideo")
    pagina.click(".modal-foot .btn-orange")
    assert "es alguno de: Canelones, Montevideo" in " ".join(
        pagina.text_content("#criterios").split())
    pagina.click("#agregar-demografico")
    pagina.select_option('.modal-box [name="dimension"]', "sexo")
    pagina.check('.modal-box [data-categoria][value="F"]')
    pagina.check("#criterio-excepto")
    sync_api.expect(pagina.locator("#resumen-categorias")).to_have_text(
        "No es ninguno de: Femenino")
    pagina.click(".modal-foot .btn-orange")
    assert "no es ninguno de: Femenino" in " ".join(pagina.text_content("#criterios").split())
    # La edad sigue siendo un número.
    pagina.click("#agregar-demografico")
    pagina.select_option('.modal-box [name="dimension"]', "edad")
    assert pagina.locator('.modal-box [data-seccion="categorias"]').is_hidden()
    pagina.click(".modal-foot .btn-outline")
    pagina.click("#correr")
    pagina.wait_for_selector("#tabla-demografica, #resultado .empty, #resultado .vacio")


def test_la_composicion_del_resultado_compara_segmento_y_muestra(pagina):
    pagina.click('[data-pagina="consultas"]')
    pagina.wait_for_selector("#agregar-demografico")
    pagina.click("#agregar-demografico")
    pagina.select_option('.modal-box [name="dimension"]', "edad")
    pagina.select_option('.modal-box [name="operador"]', "gte")
    pagina.fill('.modal-box [name="valor"]', "1")
    pagina.click(".modal-foot .btn-orange")
    pagina.click("#parametros")
    pagina.fill('.modal-box [name="limite"]', "4")
    pagina.click(".modal-foot .btn-dark")
    pagina.click("#correr")
    pagina.wait_for_selector("#tabla-demografica")
    pagina.click("#ver-composicion")
    pagina.wait_for_selector("[data-composicion-resultado]")
    assert pagina.text_content("[data-muestra]").strip() == "4"
    segmento = int(pagina.text_content("[data-segmento]"))
    assert segmento > 4
    sync_api.expect(pagina.locator('[data-comparacion="sexo"]')).to_be_visible()
    semilla = pagina.text_content("[data-semilla]")
    # Otro sorteo: la composición se recalcula sola, con la semilla nueva.
    pagina.click("#volver-a-sortear")
    pagina.wait_for_function(
        "(s) => document.querySelector('[data-semilla]')?.textContent !== s", arg=semilla)
    pagina.wait_for_selector("[data-composicion-resultado]")
    assert int(pagina.text_content("[data-segmento]")) == segmento
    # Y se cruza con el mismo componente que la sección Composición.
    pagina.select_option("#cruce-a", "sexo")
    pagina.select_option("#cruce-b", "localidad")
    pagina.click("#cruzar-composicion")
    pagina.wait_for_selector('[data-cruce="cruce-segmento"]')
    sync_api.expect(pagina.locator('[data-cruce="cruce"]')).to_contain_text("Muestra")


def test_los_pasos_de_la_audiencia_se_leen_y_se_revisan(pagina):
    _abrir(pagina, OLA_2)
    pagina.select_option("#estado-encuesta", "en_campo")
    pagina.wait_for_selector("#agregar-desde-consulta")
    pagina.click("#agregar-desde-consulta")
    pagina.wait_for_selector("#aviso-agregando")
    pagina.click("#agregar-demografico")
    pagina.select_option('.modal-box [name="dimension"]', "sexo")
    pagina.check('.modal-box [data-categoria][value="F"]')
    pagina.check('.modal-box [data-categoria][value="M"]')
    pagina.click(".modal-foot .btn-orange")
    pagina.click("#correr")
    pagina.wait_for_selector("#agregar-a-encuesta")
    pagina.click("#agregar-a-encuesta")
    pagina.fill('.modal-box [name="cantidad"]', "2")
    pagina.click(".modal-foot .btn-orange")
    pagina.wait_for_selector("[data-agregado]")
    pagina.click(".modal-foot .btn-orange")
    pagina.wait_for_selector("#tabla-pasos-audiencia")
    assert pagina.locator("[data-detalle-paso]").first.is_hidden()
    pagina.click('[data-desplegar-paso="0"]')
    criterios = " ".join(pagina.locator("[data-detalle-paso] [data-criterio-legible]")
                         .all_text_contents())
    assert "Sexo es alguno de: Femenino, Masculino" in " ".join(criterios.split())
    pagina.click('[data-revisar-consulta="0"]')
    pagina.wait_for_selector("#aviso-revisando")
    assert OLA_2 in pagina.text_content("#aviso-revisando")
    assert "Femenino" in pagina.text_content("#criterios")
