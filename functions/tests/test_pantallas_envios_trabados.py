"""PEDIDO de envíos trabados (D101), en la pantalla: la app entera, en modo
demo, en Chromium.

* La vista previa de un mensaje con un envío trabado lo dice —desde cuándo— y
  ofrece «Reanudar lo que falta» y «Cerrarlo» (R-ENV.1, R-ENV.2).
* Reanudar sigue el envío hasta el resumen; cerrar pide confirmación y deja
  el mensaje listo para volver a enviarse.
"""

import pytest

sync_api = pytest.importorskip("playwright.sync_api")

from test_modal_de_ingesta_procesando import PUBLICO, navegador, servidor_web  # noqa: E402,F401
from test_pantallas_pedido_mensajes_canales_seleccion import _abrir_encuesta  # noqa: E402

OLA_1 = "Ola 1 — Consumo de bebidas"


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


def _abrir_envio_trabado(pagina):
    # El envío de la invitación de la Ola 1 quedó trabado, como el trabajo 40.
    pagina.evaluate("""async () => {
        const api = await import('/js/api.js');
        const { items } = await api.encuestas.listar({});
        const ola = items.find((e) => e.nombre === 'Ola 1 — Consumo de bebidas');
        const { items: mensajes } = await api.mensajes.listar(ola.id);
        (await import('/js/demo.js')).ajustesDemo.envioTrabadoDe = mensajes[0].id;
    }""")
    _abrir_encuesta(pagina, OLA_1)
    pagina.select_option("#estado-encuesta", "en_campo")
    pagina.wait_for_selector("[data-enviar-mensaje]:not([disabled])")
    pagina.locator("[data-enviar-mensaje]").first.click()
    aviso = pagina.locator("[data-envio-trabado]")
    aviso.wait_for()
    return aviso


def test_la_vista_previa_dice_que_esta_trabado_y_ofrece_que_hacer(pagina):
    aviso = _abrir_envio_trabado(pagina)
    sync_api.expect(aviso).to_contain_text("no avanza desde")
    sync_api.expect(aviso).to_contain_text("hace 52 min")
    sync_api.expect(aviso.locator("[data-trabado-reanudar]")).to_be_visible()
    sync_api.expect(aviso.locator("[data-trabado-cerrar]")).to_be_visible()
    # Mientras tanto no se puede lanzar otro.
    sync_api.expect(pagina.locator(".modal-foot .btn-orange")).to_be_disabled()


def test_reanudar_sigue_el_envio_hasta_el_resumen(pagina):
    aviso = _abrir_envio_trabado(pagina)
    aviso.locator("[data-trabado-reanudar]").click()
    sync_api.expect(pagina.locator(".toast").last).to_contain_text("Reanudado: 3 lote(s)")
    sync_api.expect(pagina.locator(".modal-box")).to_contain_text("Envío terminado",
                                                                  timeout=15000)


def test_cerrar_pide_confirmacion_y_libera_el_mensaje(pagina):
    aviso = _abrir_envio_trabado(pagina)
    aviso.locator("[data-trabado-cerrar]").click()
    confirmacion = pagina.locator(".modal-box")
    sync_api.expect(confirmacion).to_contain_text("Cerrar el trabajo trabado")
    pagina.click(".modal-foot >> text=Cerrarlo")
    sync_api.expect(pagina.locator(".toast").last).to_contain_text("Quedó registrado")
    # Vuelve la vista previa, ya sin el envío en curso: se puede enviar.
    pagina.wait_for_selector("#envio-previa")
    sync_api.expect(pagina.locator("[data-envio-trabado]")).to_have_count(0)
    sync_api.expect(pagina.locator("[data-envio-en-curso]")).to_have_count(0)
