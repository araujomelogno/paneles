"""Mapear una demográfica de un `.xlsx` o `.csv` (D107), en Chromium.

El bug: con un `.sav` el servidor manda los valores de cada variable y la
pantalla ofrece un desplegable por valor; con un Excel las filas nacían sin
valores y marcar `GENERO` como «Demográfica · Sexo» no mostraba nada.

* un `.xlsx` y un `.csv`, con texto o con códigos, muestran la tabla con la
  sugerencia y los conteos, y el mapeo viaja al ingestar;
* editar las opciones actualiza la tabla sin pisar lo elegido a mano;
* una categórica sin valores lo dice en la fila;
* por encima del tope la columna es abierta y no se ofrece media lista.

La sugerencia sale de la ruta real contra Postgres. SheetJS se baja de un CDN:
acá se reemplaza por un módulo que devuelve la matriz del `.xlsx` de la prueba
(leída con openpyxl), con el contrato de `sheet_to_json(…, {header: 1, raw:
false})`: todo texto.
"""

import json

import openpyxl
import pytest

from panel_api import ruteo

sync_api = pytest.importorskip("playwright.sync_api")

from test_modal_de_ingesta_procesando import (  # noqa: E402,F401
    ARNES, carga, navegador, servidor_web,
)

# Una prueba que cuenta pedidos necesita verlos todos: la página los anota.
ARNES_CON_SUGERENCIA = ARNES.replace("window.pedidos = [];", """window.pedidos = [];
  window.sugerencias = [];
  api.atributos.sugerirMapeo = async (clave, valores, etiquetas) => {
    window.sugerencias.push({ clave, valores, etiquetas });
    return JSON.parse(await window.sugerirEnElServidor(
      clave, JSON.stringify({ valores, etiquetas })));
  };""")


@pytest.fixture
def pagina(navegador, servidor_web, carga, ctx, actor):  # noqa: F811
    contexto = navegador.new_context()
    pagina = contexto.new_page()
    errores = []
    pagina.on("pageerror", lambda e: errores.append(str(e)))

    def sugerir(clave, cuerpo):
        _, salida = ruteo.despachar(
            "POST", f"/atributos/{clave}/sugerir-mapeo", json.loads(cuerpo),
            {}, actor("analista"), ctx)
        return json.dumps(salida, default=str)

    pagina.expose_function("sugerirEnElServidor", sugerir)
    pagina.route(f"{servidor_web}/prueba-ingesta.html", lambda ruta: ruta.fulfill(
        content_type="text/html",
        body=ARNES_CON_SUGERENCIA.replace("CARGA_ID", str(carga["id"]))))
    pagina.goto(f"{servidor_web}/prueba-ingesta.html")
    pagina.wait_for_function("window.listo === true")
    yield pagina
    assert not errores, errores
    contexto.close()


def _subir_csv(pagina, tmp_path, columnas, filas, espera="GENERO"):
    archivo = tmp_path / "respuestas.csv"
    archivo.write_text(
        "\n".join(",".join(str(v) for v in f) for f in [columnas, *filas]),
        encoding="utf-8")
    _subir(pagina, archivo, espera)


def _subir_xlsx(pagina, tmp_path, columnas, filas, espera="GENERO"):
    archivo = tmp_path / "respuestas.xlsx"
    libro = openpyxl.Workbook()
    for fila in [columnas, *filas]:
        libro.active.append(fila)
    libro.save(archivo)

    matriz = [["" if v is None else str(v) for v in fila]
              for fila in openpyxl.load_workbook(archivo).active.iter_rows(values_only=True)]
    pagina.route("https://cdn.jsdelivr.net/npm/xlsx*/**", lambda ruta: ruta.fulfill(
        content_type="text/javascript", headers={"Access-Control-Allow-Origin": "*"},
        body=f"""const hoja = {json.dumps(matriz)};
            export const read = () => ({{ SheetNames: ['Hoja 1'], Sheets: {{ 'Hoja 1': hoja }} }});
            export const utils = {{ sheet_to_json: (h) => h }};"""))
    _subir(pagina, archivo, espera)


def _subir(pagina, archivo, espera):
    pagina.set_input_files("#archivo", str(archivo))
    pagina.wait_for_selector("#columna-id:not([disabled])")
    pagina.wait_for_function(
        "(codigo) => [...document.querySelectorAll('.p-codigo')].some((c) => c.value === codigo)",
        arg=espera)


def _fila(pagina, codigo):
    clave = pagina.evaluate(
        """(codigo) => [...document.querySelectorAll('.pregunta-fila')].find(
             (f) => f.querySelector('.p-codigo').value === codigo).dataset.clave""", codigo)
    return pagina.locator(f'.pregunta-fila[data-clave="{clave}"]')


def _marcar(pagina, codigo, atributo="sexo"):
    fila = _fila(pagina, codigo)
    fila.locator(f'.p-rol option[value="{atributo}"]').wait_for(state="attached")
    fila.locator(".p-rol").select_option(atributo)
    return fila


def _tabla(pagina):
    """`[(texto del valor, categoría elegida)]` de la tabla de mapeo."""
    pagina.wait_for_selector(".p-mapeo")
    return [tuple(par) for par in pagina.evaluate(
        """[...document.querySelectorAll('.p-mapeo-valor')].map((v) => [
             v.querySelector('.p-mapeo-crudo').textContent.trim(),
             v.querySelector('.m-cat').value])""")]


GENEROS = [[1, "Femenino", "Fernet"], [2, "Masculino", "Whisky"],
           [3, "Femenino", "Fernet"], [4, "", "Vino"]]
CODIGOS = [[1, 1, "Fernet"], [2, 2, "Whisky"], [3, 1, "Fernet"], [4, 10, "Vino"]]
COLUMNAS = ["ID", "GENERO", "P1"]


@pytest.mark.parametrize("subir", [_subir_xlsx, _subir_csv])
def test_marcar_genero_como_sexo_ofrece_el_mapeo(pagina, tmp_path, subir):
    subir(pagina, tmp_path, COLUMNAS, GENEROS)
    fila = _marcar(pagina, "GENERO")
    # La celda vacía no es un valor para mapear.
    assert _tabla(pagina) == [("Femenino (2)", "F"), ("Masculino (1)", "M")]
    assert fila.locator(".p-aviso").count() == 0
    # La sugerencia recibe los valores del archivo, como los de un `.sav`.
    assert pagina.evaluate("window.sugerencias") == [
        {"clave": "sexo", "valores": ["Femenino", "Masculino"], "etiquetas": {}}]


@pytest.mark.parametrize("subir", [_subir_xlsx, _subir_csv])
def test_con_codigos_se_mapea_y_las_opciones_dan_la_sugerencia(pagina, tmp_path, subir):
    subir(pagina, tmp_path, COLUMNAS, CODIGOS)
    fila = _marcar(pagina, "GENERO")
    # Ordenados como números, y sin etiquetas no hay qué sugerir.
    assert _tabla(pagina) == [("1 (2)", ""), ("2 (1)", ""), ("10 (1)", "")]

    fila.locator(".p-opciones").fill("1=Femenino; 2=Masculino")
    pagina.wait_for_selector(".p-mapeo-crudo >> text=1 · Femenino")
    assert _tabla(pagina) == [
        ("1 · Femenino (2)", "F"), ("2 · Masculino (1)", "M"), ("10 (1)", "")]


def test_el_mapeo_viaja_al_ingestar(pagina, tmp_path):
    _subir_xlsx(pagina, tmp_path, COLUMNAS, GENEROS)
    _marcar(pagina, "GENERO")
    _tabla(pagina)
    _fila(pagina, "P1").locator(".p-texto").fill("¿Qué bebida consume?")
    pagina.locator(".modal-foot .btn", has_text="Ingestar").click()
    pagina.wait_for_function("window.pedidos.length >= 1")
    assert pagina.evaluate("window.pedidos[0].demograficas") == {
        "GENERO": {"campo": "sexo", "mapeo": {"Femenino": "F", "Masculino": "M"}}}


def test_editar_las_opciones_no_pisa_lo_elegido_a_mano(pagina, tmp_path):
    _subir_csv(pagina, tmp_path, COLUMNAS, CODIGOS)
    fila = _marcar(pagina, "GENERO")
    _tabla(pagina)
    pagina.select_option('.m-cat[data-valor="10"]', "M")
    fila.locator(".p-opciones").press_sequentially("1=Femenino")
    pagina.wait_for_selector(".p-mapeo-crudo >> text=1 · Femenino")
    assert _tabla(pagina) == [("1 · Femenino (2)", "F"), ("2 (1)", ""), ("10 (1)", "M")]
    # Un pedido al marcar y uno al terminar de escribir, no uno por tecla.
    assert pagina.evaluate("window.sugerencias.length") == 2


def test_cambiar_de_atributo_reinicia_el_mapeo(pagina, tmp_path):
    _subir_csv(pagina, tmp_path, COLUMNAS, CODIGOS)
    fila = _marcar(pagina, "GENERO")
    _tabla(pagina)
    pagina.select_option('.m-cat[data-valor="10"]', "M")
    fila.locator(".p-rol").select_option("documento")
    assert pagina.locator(".p-mapeo").count() == 0
    _marcar(pagina, "GENERO")
    assert _tabla(pagina)[2] == ("10 (1)", "")


def test_una_categorica_sin_valores_lo_dice_en_la_fila(pagina, tmp_path):
    _subir_csv(pagina, tmp_path, COLUMNAS, [[1, "", "Fernet"], [2, "", "Vino"]])
    fila = _marcar(pagina, "GENERO")
    aviso = fila.locator(".p-aviso")
    sync_api.expect(aviso).to_contain_text("No hay valores para mapear: cargá las opciones")
    assert pagina.locator(".p-mapeo").count() == 0

    # Con las opciones cargadas aparece la tabla y se va el aviso; al
    # borrarlas, al revés.
    fila.locator(".p-opciones").fill("1=Femenino; 2=Masculino")
    assert _tabla(pagina) == [("1 · Femenino", "F"), ("2 · Masculino", "M")]
    assert aviso.count() == 0
    fila.locator(".p-opciones").fill("")
    sync_api.expect(aviso).to_contain_text("No hay valores para mapear")
    assert pagina.locator(".p-mapeo").count() == 0


@pytest.mark.parametrize("distintos,tipo,mapeables", [(200, "cerrada", 200), (201, "abierta", 0)])
def test_por_encima_del_tope_la_columna_es_abierta(pagina, tmp_path, distintos, tipo, mapeables):
    _subir_csv(pagina, tmp_path, COLUMNAS,
               [[i, f"valor {i}", "Fernet"] for i in range(distintos)])
    fila = _fila(pagina, "GENERO")
    assert fila.locator(".p-tipo").input_value() == tipo
    assert _fila(pagina, "P1").locator(".p-tipo").input_value() == "cerrada"
    _marcar(pagina, "GENERO")
    if mapeables:
        assert len(_tabla(pagina)) == mapeables
    else:
        sync_api.expect(fila.locator(".p-aviso")).to_contain_text(
            "demasiados valores distintos")
        assert pagina.locator(".p-mapeo").count() == 0
