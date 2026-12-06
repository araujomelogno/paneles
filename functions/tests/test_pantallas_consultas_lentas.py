"""PEDIDO_consultas_lentas (D106), en la pantalla: la app entera, en modo
demo, en Chromium.

* R-LEN.4 — cambiar el cruce cuatro veces seguidas deja **un** pedido de
  composición, y un cambio con otro pedido en curso lo cancela: nunca hay dos.
* R-LEN.3 — la composición usa el segmento guardado de la ejecución.
* R-LEN.6 — mientras carga se ve el tiempo; si falla o la pantalla deja de
  esperar, el motivo y «Reintentar». Nunca en blanco ni girando.
"""

import pytest

sync_api = pytest.importorskip("playwright.sync_api")

from test_modal_de_ingesta_procesando import navegador, servidor_web  # noqa: E402,F401
from test_pantallas_convocatoria_y_mensajes import pagina  # noqa: E402,F401

# Un doble de `api.consultas.composicion` que cuenta: cuántas veces se llamó,
# cuántas hay en curso (y el máximo), y cuántas se cancelaron. Respeta la
# señal como lo hace el `fetch` de verdad y, si no se cancela, delega en la
# original pasado `window.demoraMs`.
DOBLE = """async () => {
  const api = await import('/js/api.js');
  const original = api.consultas.composicion;
  Object.assign(window, { llamadas: 0, enCurso: 0, maximo: 0, cancelados: 0,
                          demoraMs: window.demoraMs ?? 0, conEjecucion: [] });
  api.consultas.composicion = (pedido) => {
    window.llamadas += 1;
    window.enCurso += 1;
    window.maximo = Math.max(window.maximo, window.enCurso);
    window.conEjecucion.push(pedido.ejecucionId || null);
    return new Promise((resolver, rechazar) => {
      let listo = false;
      const fin = () => { if (!listo) { listo = true; window.enCurso -= 1; } };
      pedido.signal?.addEventListener('abort', () => {
        if (listo) return;
        fin();
        window.cancelados += 1;
        rechazar(new DOMException('cancelado', 'AbortError'));
      }, { once: true });
      setTimeout(() => {
        if (pedido.signal?.aborted) return;
        original(pedido).then((r) => { fin(); resolver(r); }, (e) => { fin(); rechazar(e); });
      }, window.demoraMs);
    });
  };
}"""


def _consulta_demografica(pagina):
    pagina.click('[data-pagina="consultas"]')
    pagina.wait_for_selector("#agregar-demografico")
    pagina.click("#agregar-demografico")
    pagina.select_option('.modal-box [name="dimension"]', "edad")
    pagina.select_option('.modal-box [name="operador"]', "gte")
    pagina.fill('.modal-box [name="valor"]', "1")
    pagina.click(".modal-foot .btn-orange")
    pagina.click("#correr")
    pagina.wait_for_selector("#tabla-demografica")


def _abrir_composicion(pagina):
    pagina.click("#ver-composicion")
    pagina.wait_for_selector("[data-composicion-resultado]")
    pagina.wait_for_function("window.enCurso === 0")


def _cruzar(pagina, a, b):
    pagina.select_option("#cruce-a", a)
    pagina.select_option("#cruce-b", b)
    pagina.click("#cruzar-composicion")


def test_cuatro_cambios_seguidos_dejan_un_solo_pedido(pagina):
    _consulta_demografica(pagina)
    pagina.evaluate(DOBLE)
    _abrir_composicion(pagina)
    assert pagina.evaluate("window.llamadas") == 1
    # R-LEN.3 — pide con la ejecución: el servidor usa el segmento guardado.
    assert pagina.evaluate("window.conEjecucion[0]")
    sync_api.expect(pagina.locator("[data-composicion-resultado]")).not_to_contain_text(
        "No se encontró el segmento guardado")

    # Cuatro cambios seguidos, antes de que pase la espera: un pedido.
    for a, b in [("sexo", "localidad"), ("localidad", "sexo"),
                 ("sexo", "tramo_etario"), ("tramo_etario", "localidad")]:
        _cruzar(pagina, a, b)
    pagina.wait_for_selector('[data-cruce="cruce-segmento"]')
    pagina.wait_for_function("window.enCurso === 0")
    assert pagina.evaluate("window.llamadas") == 2
    assert pagina.evaluate("window.maximo") == 1
    # Y es el último cambio el que quedó a la vista.
    assert pagina.input_value("#cruce-a") == "tramo_etario"


def test_un_cambio_con_un_pedido_en_curso_lo_cancela(pagina):
    _consulta_demografica(pagina)
    pagina.evaluate("window.demoraMs = 1500")
    pagina.evaluate(DOBLE)
    pagina.click("#ver-composicion")
    pagina.wait_for_function("window.enCurso === 1")
    # Mientras carga se ve cuánto lleva.
    sync_api.expect(pagina.locator("[data-composicion-transcurrido]")).to_have_text(
        "1 s", timeout=3000)
    pagina.wait_for_selector("[data-composicion-resultado]", timeout=5000)

    _cruzar(pagina, "sexo", "localidad")
    pagina.wait_for_function("window.enCurso === 1")
    # Los controles siguen a mano mientras carga: otro cambio cancela el anterior.
    _cruzar(pagina, "localidad", "sexo")
    pagina.wait_for_function("window.cancelados === 1")
    pagina.wait_for_function("window.enCurso === 0", timeout=5000)
    assert pagina.evaluate("window.maximo") == 1
    sync_api.expect(pagina.locator('[data-cruce="cruce-segmento"]')).to_be_visible()
    assert pagina.input_value("#cruce-a") == "localidad"


def test_un_pedido_que_falla_muestra_el_motivo_y_reintentar(pagina):
    _consulta_demografica(pagina)
    pagina.evaluate("""async () => {
        const api = await import('/js/api.js');
        window.original = api.consultas.composicion;
        api.consultas.composicion = async () => {
          throw new api.ErrorApi(api.mensajeSinCuerpo(503), 503, {});
        };
    }""")
    pagina.click("#ver-composicion")
    error = pagina.locator("[data-composicion-error]")
    sync_api.expect(error).to_contain_text("tardó demasiado en responder o está ocupado")
    sync_api.expect(pagina.locator("[data-composicion-cargando]")).to_have_count(0)
    pagina.evaluate("""async () => {
        (await import('/js/api.js')).consultas.composicion = window.original; }""")
    error.locator("[data-composicion-reintentar]").click()
    pagina.wait_for_selector("[data-composicion-resultado]")
    sync_api.expect(pagina.locator("[data-composicion-error]")).to_have_count(0)


def test_la_pantalla_corta_su_propia_espera_antes_que_hosting(pagina):
    _consulta_demografica(pagina)
    pagina.evaluate("""async () => {
        (await import('/js/api.js')).consultas.tiempoComposicionMs = 600;
        (await import('/js/demo.js')).ajustesDemo.composicionLentaMs = 5000;
    }""")
    pagina.click("#ver-composicion")
    error = pagina.locator("[data-composicion-error]")
    sync_api.expect(error).to_contain_text("se dejó de esperar", timeout=4000)
    sync_api.expect(pagina.locator("[data-composicion-cargando]")).to_have_count(0)
    pagina.evaluate("""async () => {
        (await import('/js/demo.js')).ajustesDemo.composicionLentaMs = 0; }""")
    error.locator("[data-composicion-reintentar]").click()
    pagina.wait_for_selector("[data-composicion-resultado]")
