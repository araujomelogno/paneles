"""Cambiar de página mientras la anterior todavía carga (D108), en Chromium.

El bug: todas las páginas escribían en el mismo `#main`, y una que terminaba
de cargar tarde pisaba a la que se estaba mirando —con su contenido o con
«Cannot set properties of null (setting 'innerHTML')»—.

La carrera no se deja al azar: se **retiene** la respuesta de la primera
página, se cambia de página, y recién entonces se la suelta. La app entera, en
modo demo.

* ni el contenido ni el error de la página anterior llegan a la pantalla, y el
  error queda en la consola;
* el error de la página que se está mirando se sigue mostrando;
* una carga vieja no le cambia los botones a la nueva, aunque compartan ids ni
  aunque sean dos fichas de la misma sección;
* lo que sigue solo (retomar una ingesta, el avance de una consulta completa)
  no se pinta en otra página;
* una página que ya no se mira no saca de adelante a la que sí.
"""

import pytest

sync_api = pytest.importorskip("playwright.sync_api")

from test_modal_de_ingesta_procesando import PUBLICO, navegador, servidor_web  # noqa: E402,F401

# `retener('paneles.listar')`: la primera llamada espera a `soltar()`; las
# demás pasan de largo. Con un texto, en lugar de contestar falla con él.
RETENER = """async () => {
  const api = await import('/js/api.js');
  window.retener = (ruta, falla = null) => {
    const [grupo, metodo] = ruta.split('.');
    const original = api[grupo][metodo].bind(api[grupo]);
    let primera = true;
    window.retenida = false;
    api[grupo][metodo] = async (...args) => {
      if (!primera) return original(...args);
      primera = false;
      window.retenida = true;
      await new Promise((listo) => { window.soltar = listo; });
      if (falla) throw new Error(falla);
      return original(...args);
    };
  };
  window.reemplazar = (ruta, valor) => {
    const [grupo, metodo] = ruta.split('.');
    window.llamadas = [];
    api[grupo][metodo] = async (...args) => { window.llamadas.push(args); return valor; };
  };
}"""


@pytest.fixture
def pagina(navegador, servidor_web):  # noqa: F811
    contexto = navegador.new_context()
    pagina = contexto.new_page()
    errores = []
    pagina.consola = []
    pagina.on("pageerror", lambda e: errores.append(str(e)))
    pagina.on("console", lambda m: pagina.consola.append(m.text) if m.type == "error" else None)
    html = (PUBLICO / "index.html").read_text(encoding="utf-8").replace(
        "window.firebaseConfig = {", "window.firebaseConfigDeOtroLado = {")
    pagina.route(f"{servidor_web}/index.html", lambda ruta: ruta.fulfill(
        content_type="text/html", body=html))
    pagina.goto(f"{servidor_web}/index.html")
    # La primera página, entera: si no, la carrera sería con ella.
    pagina.wait_for_selector("#tabla table")
    pagina.evaluate(RETENER)
    yield pagina
    assert not errores, errores
    contexto.close()


def _ir(pagina, seccion):
    pagina.click(f'[data-pagina="{seccion}"]')


def _retener_y_dejar(pagina, ruta, seccion, falla=None):
    """Entra a `seccion` y la deja esperando la respuesta de `ruta`."""
    pagina.evaluate("([r, f]) => window.retener(r, f)", [ruta, falla])
    _ir(pagina, seccion)
    pagina.wait_for_function("window.retenida === true")


def _soltar(pagina):
    """Suelta la respuesta y le da tiempo a la página vieja a seguir: lo que
    hace después encadena otros pedidos, con la latencia del modo demo."""
    pagina.evaluate("window.soltar()")
    pagina.wait_for_timeout(600)


# ── La pantalla es de la última navegación ────────────────────────────

def test_el_contenido_de_la_pagina_anterior_no_pisa_la_nueva(pagina):
    _retener_y_dejar(pagina, "paneles.listar", "paneles")
    _ir(pagina, "cumplimiento")
    pagina.wait_for_selector("#main #auditoria")
    _soltar(pagina)

    sync_api.expect(pagina.locator("#main #auditoria")).to_be_visible()
    sync_api.expect(pagina.locator("#con-archivados")).to_have_count(0)
    assert pagina.locator("#main").count() == 1
    assert pagina.consola == []


def test_el_error_de_la_pagina_anterior_no_se_muestra_pero_queda_en_la_consola(pagina):
    _retener_y_dejar(pagina, "paneles.listar", "paneles", falla="se cayó el listado")
    _ir(pagina, "cumplimiento")
    pagina.wait_for_selector("#main #auditoria")
    _soltar(pagina)

    sync_api.expect(pagina.locator("#main #auditoria")).to_be_visible()
    sync_api.expect(pagina.locator("#main")).not_to_contain_text("se cayó el listado")
    assert any("se cayó el listado" in linea for linea in pagina.consola)


def test_el_error_de_la_pagina_que_se_mira_se_sigue_mostrando(pagina):
    _retener_y_dejar(pagina, "paneles.listar", "paneles", falla="se cayó el listado")
    _soltar(pagina)
    sync_api.expect(pagina.locator("#main .alert")).to_contain_text("se cayó el listado")
    assert any("se cayó el listado" in linea for linea in pagina.consola)


def test_salir_de_whatsapp_antes_de_que_cargue_no_rompe_la_nueva(pagina):
    """El síntoma con el que apareció: la bandeja buscaba `#wa-grupo` cuando ya
    no estaba y el error se veía en la página siguiente."""
    _retener_y_dejar(pagina, "bandejaWhatsapp.grupos", "whatsapp")
    _ir(pagina, "paneles")
    pagina.wait_for_selector("#con-archivados")
    _soltar(pagina)
    sync_api.expect(pagina.locator("#con-archivados")).to_be_visible()
    sync_api.expect(pagina.locator("#main")).not_to_contain_text("Cannot set properties")
    assert pagina.consola == []


# ── Tampoco los botones ───────────────────────────────────────────────

def test_una_carga_vieja_no_cambia_un_boton_con_el_mismo_id(pagina):
    """Puntos y Paneles tienen un `#nuevo`: el premio que llega tarde no puede
    quedarse con el botón «+ Nuevo panel»."""
    _retener_y_dejar(pagina, "premios.listar", "gamificacion")
    _ir(pagina, "paneles")
    pagina.wait_for_selector("#nuevo")
    _soltar(pagina)

    pagina.click("#nuevo")
    sync_api.expect(pagina.locator(".modal-box")).to_contain_text("Nuevo panel")


def _encuestas_con_cargas(pagina):
    return pagina.evaluate("""async () => {
      const api = await import('/js/api.js');
      const { items } = await api.encuestas.listar();
      const con = [];
      for (const e of items) {
        const entera = await api.encuestas.ver(e.id);
        if ((entera.cargas || []).length || entera.alchemer) con.push(e.id);
      }
      return con;
    }""")


def test_una_ficha_vieja_no_engancha_sus_botones_en_la_de_otra_encuesta(pagina):
    """Dos fichas de la misma sección comparten todos los ids. Si la primera
    siguiera de largo, «Guardar temáticas» de la segunda guardaría en la
    primera."""
    primera, segunda = _encuestas_con_cargas(pagina)[:2]
    _ir(pagina, "encuestas")
    pagina.wait_for_selector(f'[data-encuesta="{segunda}"]')
    pagina.evaluate("window.retener('tematicas.taxonomia')")
    pagina.click(f'[data-encuesta="{primera}"]')
    pagina.wait_for_function("window.retenida === true")
    _ir(pagina, "encuestas")
    pagina.click(f'[data-encuesta="{segunda}"]')
    pagina.wait_for_selector("#participacion table, #participacion .empty-state")
    _soltar(pagina)

    pagina.evaluate("window.reemplazar('encuestas.guardarTematicas', { tematicas: [] })")
    pagina.click("#guardar-tematicas")
    pagina.wait_for_function("window.llamadas.length > 0")
    assert [args[0] for args in pagina.evaluate("window.llamadas")] == [segunda]


# ── Tampoco navega ────────────────────────────────────────────────────

def _cambiar_estado_y_dejar(pagina, encuesta_id):
    _ir(pagina, "encuestas")
    pagina.click(f'[data-encuesta="{encuesta_id}"]')
    pagina.wait_for_selector("#participacion table, #participacion .empty-state")
    pagina.evaluate("window.retener('encuestas.cambiarEstado')")
    actual = pagina.input_value("#estado-encuesta")
    pagina.select_option("#estado-encuesta", "en_campo" if actual != "en_campo" else "cerrada")
    pagina.wait_for_function("window.retenida === true")


def test_guardar_en_una_ficha_que_se_dejo_no_vuelve_a_ella(pagina):
    """Cambiar el estado termina volviendo a pintar la ficha. Si mientras
    tanto se pasó a Consultas, eso la sacaba de adelante."""
    primera = _encuestas_con_cargas(pagina)[0]
    _cambiar_estado_y_dejar(pagina, primera)
    _ir(pagina, "consultas")
    pagina.wait_for_selector("#correr")
    _soltar(pagina)
    sync_api.expect(pagina.locator("#correr")).to_be_visible()
    sync_api.expect(pagina.locator("#nav .nav-item.active")).to_have_attribute(
        "data-pagina", "consultas")


def test_ni_a_ella_desde_la_ficha_de_otra_encuesta(pagina):
    primera, segunda = _encuestas_con_cargas(pagina)[:2]
    nombre = pagina.evaluate("""async (id) =>
      (await (await import('/js/api.js')).encuestas.ver(id)).nombre""", segunda)
    _cambiar_estado_y_dejar(pagina, primera)
    _ir(pagina, "encuestas")
    pagina.click(f'[data-encuesta="{segunda}"]')
    pagina.wait_for_selector("#participacion table, #participacion .empty-state")
    _soltar(pagina)
    sync_api.expect(pagina.locator("#main .page-header h2")).to_contain_text(nombre)


# ── Lo que sigue solo ─────────────────────────────────────────────────

def test_retomar_una_ingesta_no_pinta_el_avance_en_otra_pagina(pagina):
    pagina.evaluate("""async () => {
      const api = await import('/js/api.js');
      api.ingestas.listar = async () => {
        window.retenida = true;
        await new Promise((listo) => { window.soltar = listo; });
        return { items: [{ trabajo_id: 't-1', terminal: false }] };
      };
      window.seguidas = 0;
      api.ingestas.ver = async () => { window.seguidas += 1; return new Promise(() => {}); };
    }""")
    _ir(pagina, "panelistas")
    pagina.wait_for_function("window.retenida === true")
    _ir(pagina, "paneles")
    pagina.wait_for_selector("#con-archivados")
    _soltar(pagina)

    assert pagina.evaluate("window.seguidas") == 0
    sync_api.expect(pagina.locator("#control-ingesta")).to_have_count(0)


def test_el_avance_de_una_consulta_completa_no_se_pinta_en_la_ficha(pagina):
    """La ficha de la encuesta también tiene un `#resultado`."""
    pagina.evaluate("""async () => {
      const api = await import('/js/api.js');
      api.consultas.ejecuciones = async () => ({ items: [{ ejecucion_id: 'e-1',
        criterios: ['x'], estado: 'procesando', estado_etiqueta: 'En curso',
        porcentaje: 10, creado_en: '2026-12-01T10:00:00Z' }] });
      window.sondeos = 0;
      api.consultas.ejecucion = async () => {
        window.sondeos += 1;
        await new Promise((listo) => { window.soltar = listo; });
        return { ejecucion_id: 'e-1', estado: 'procesando', estado_etiqueta: 'En curso',
                 terminal: false, porcentaje: 10, criterios: ['x'] };
      };
    }""")
    _ir(pagina, "consultas")
    pagina.click("[data-ejecucion]")
    pagina.wait_for_function("window.sondeos === 1")
    _ir(pagina, "encuestas")
    pagina.locator("[data-encuesta]").first.click()
    pagina.wait_for_selector("#participacion table, #participacion .empty-state")
    _soltar(pagina)
    sync_api.expect(pagina.locator("#progreso-completa")).to_have_count(0)

    # Y al volver a Consultas se retoma.
    _ir(pagina, "consultas")
    pagina.wait_for_function("window.sondeos === 2")
    pagina.evaluate("window.soltar()")
    sync_api.expect(pagina.locator("#progreso-completa")).to_be_visible()
