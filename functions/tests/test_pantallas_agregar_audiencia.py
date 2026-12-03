"""PEDIDO de agregar audiencia (D100), en la pantalla: la app entera, en modo
demo, en Chromium.

* Por encima del umbral, el agregado corre en segundo plano y la ventana
  sigue su estado hasta mostrar el resultado de siempre (R-AUD.3).
* Un 502 de Hosting —sin cuerpo— se muestra como un mensaje que se entiende,
  no como «Error 502» (R-AUD.4).
"""

import pytest

sync_api = pytest.importorskip("playwright.sync_api")

from test_modal_de_ingesta_procesando import PUBLICO, navegador, servidor_web  # noqa: E402,F401
from test_pantallas_pedido_mensajes_canales_seleccion import (  # noqa: E402
    OLA_2, _abrir_encuesta,
)


@pytest.fixture
def pagina(navegador, servidor_web):  # noqa: F811
    contexto = navegador.new_context()
    pagina = contexto.new_page()
    errores = []
    pagina.on("pageerror", lambda e: errores.append(str(e)))
    html = (PUBLICO / "index.html").read_text(encoding="utf-8").replace(
        "window.firebaseConfig = {", "window.firebaseConfigDeOtroLado = {")
    pagina.route(f"{servidor_web}/index.html", lambda ruta: ruta.fulfill(
        content_type="text/html", body=html))
    pagina.goto(f"{servidor_web}/index.html")
    pagina.wait_for_selector('[data-pagina="encuestas"]')
    yield pagina
    assert not errores, errores
    contexto.close()


def _hasta_agregar(pagina):
    _abrir_encuesta(pagina, OLA_2)
    pagina.select_option("#estado-encuesta", "en_campo")
    pagina.click("#agregar-desde-consulta")
    pagina.wait_for_selector("#aviso-agregando")
    pagina.click("#agregar-demografico")
    pagina.select_option('.modal-box [name="dimension"]', "edad")
    pagina.select_option('.modal-box [name="operador"]', "gte")
    pagina.fill('.modal-box [name="valor"]', "1")
    pagina.click(".modal-foot .btn-orange")
    pagina.click("#correr")
    pagina.wait_for_selector("#agregar-a-encuesta")
    pagina.click("#agregar-a-encuesta")
    pagina.fill('.modal-box [name="cantidad"]', "3")


def test_un_agregado_grande_se_sigue_en_segundo_plano(pagina):
    pagina.evaluate("""async () => {
        (await import('/js/demo.js')).ajustesDemo.audienciaDiferidaDesde = 2; }""")
    _hasta_agregar(pagina)
    pagina.click(".modal-foot .btn-orange")
    diferido = pagina.locator("[data-agregado-diferido]")
    sync_api.expect(diferido).to_contain_text("3 personas, en segundo plano")
    # Termina con el mismo resultado que un agregado inmediato.
    pagina.wait_for_selector("[data-agregado]", timeout=15000)
    assert int(pagina.text_content("[data-agregadas]")) <= 3
    sync_api.expect(pagina.locator(".modal-foot .btn-orange")).to_have_text("Ir a la encuesta")


def test_un_502_sin_cuerpo_se_explica(pagina):
    _hasta_agregar(pagina)
    # Lo que devuelve Hosting cuando la función se pasa de los 60 s.
    pagina.evaluate("""async () => {
        const api = await import('/js/api.js');
        api.encuestas.agregarAudiencia = async () => {
          throw new api.ErrorApi(api.mensajeSinCuerpo(502), 502, {});
        };
    }""")
    pagina.click(".modal-foot .btn-orange")
    alerta = pagina.locator("#agregar-alerta")
    sync_api.expect(alerta).to_contain_text("tardó demasiado en responder o está ocupado")
    sync_api.expect(alerta).to_contain_text("revisá el resultado antes de repetirla")
    assert "Error 502" not in alerta.text_content()
