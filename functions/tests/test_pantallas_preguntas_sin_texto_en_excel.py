"""Las preguntas sin texto de un `.xlsx` o `.csv` (D109), en Chromium.

El bug: con un Excel los textos nacen vacíos, y la ingesta se quedaba con las
filas completas y descartaba el resto sin decir nada. Con todas vacías, el
aviso no nombraba cuáles.

* una pregunta sin texto frena, con su nombre, aunque haya otras completas;
* una demográfica, una «no guardar» y la columna que identifica no lo piden;
* un encabezado largo se propone como texto, con un código corto que después
  sigue encontrando su columna;
* las cargas siguientes de la encuesta recuperan el código de cada pregunta.

La pantalla habla con las rutas reales contra Postgres (`/api/**` se despacha
en `ruteo`), y las tareas se corren como las correría Cloud Tasks: lo que se
mira al final es lo que quedó escrito en cada store.
"""

import json
from urllib.parse import parse_qsl, urlsplit

import pytest

from panel_api import db, personas, ruteo
from panel_api.errores import ErrorApi

sync_api = pytest.importorskip("playwright.sync_api")

from conftest import consentimientos  # noqa: E402
from test_ingesta_diferida import _procesar_todo  # noqa: E402
from test_modal_de_ingesta_procesando import (  # noqa: E402,F401
    carga, navegador, servidor_web,
)
from test_pantallas_mapeo_demografico_en_excel import _subir_csv as _csv  # noqa: E402
from test_pantallas_mapeo_demografico_en_excel import _subir_xlsx as _xlsx  # noqa: E402

VERSION = "consentimiento-omnibus-2026-08"   # publicada por el conftest
BEBIDA = "¿Qué bebida consume habitualmente?"
MARCA = "¿Qué marca de whisky prefiere?"

# El arnés de siempre, pero contra el servidor: sin demo y sin dobles.
SERVIDOR = """<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<link rel="stylesheet" href="/css/estilo.css"></head>
<body><div id="toast-wrap"></div><div id="modal-wrap"></div><main></main>
<script type="module">
  import { abrirCargaDePanelistas } from '/js/paginas/encuestas.js';
  abrirCargaDePanelistas({ id: CARGA_ID, nombre: 'Ómnibus agosto 2026' }, () => {});
  window.listo = true;
</script></body></html>"""


class Pantalla:
    """El modal de una carga, y los pedidos que hizo."""

    def __init__(self, pagina, ctx, tmp_path):
        self.pagina, self.ctx, self.tmp_path = pagina, ctx, tmp_path
        self.pedidos = []
        self.fallar = {}      # ruta → (status, mensaje)

    def ingestas(self):
        return [c for m, r, c in self.pedidos if m == "POST" and r.endswith("/ingesta")]

    def subir(self, columnas, filas, codigo="P1", como=_xlsx):
        """`codigo` es el de una fila que tiene que aparecer."""
        # Las filas del archivo anterior no cuentan como las de este.
        self.pagina.evaluate(
            "document.querySelectorAll('.pregunta-fila').forEach((f) => f.remove())")
        como(self.pagina, self.tmp_path, columnas, filas, espera=codigo)

    def variables(self):
        """`[(columna, código, texto)]`. En un `.sav` la columna es el código."""
        return [tuple(v) for v in self.pagina.evaluate(
            """[...document.querySelectorAll('.pregunta-fila')].map((f) => [
                 f.dataset.columna || f.querySelector('.p-codigo').value,
                 f.querySelector('.p-codigo').value,
                 f.querySelector('.p-texto').value])""")]

    def fila(self, columna):
        indice = [v[0] for v in self.variables()].index(columna)
        return self.pagina.locator(".pregunta-fila").nth(indice)

    def rol(self, columna, rol):
        fila = self.fila(columna)
        fila.locator(f'.p-rol option[value="{rol}"]').wait_for(state="attached")
        fila.locator(".p-rol").select_option(rol)

    def identifica(self, columna, tipo):
        self.pagina.select_option("#columna-id", columna)
        self.pagina.select_option("#tipo-identificador", tipo)

    def marcadas(self):
        """Las columnas con algún campo señalado."""
        return self.pagina.evaluate(
            """[...document.querySelectorAll('.pregunta-fila')]
                 .filter((f) => f.querySelector('[aria-invalid="true"]'))
                 .map((f) => f.dataset.columna)""")

    def ingestar(self):
        self.pagina.locator(".modal-foot .btn", has_text="Ingestar").click()

    def aviso(self):
        """El de arriba, que es el mismo que el del pie, junto al botón."""
        arriba = self.pagina.locator("#ing-alerta .alert").inner_text()
        assert self.pagina.locator("#ing-alerta-pie .alert").inner_text() == arriba
        return arriba

    def revisar(self):
        self.ingestar()
        self.pagina.wait_for_selector("#confirmar-importar")
        return self.ingestas()[-1]

    def confirmar(self, proveedor):
        with self.pagina.expect_response(lambda r: r.url.endswith("/ingesta")) as respuesta:
            self.pagina.click("#confirmar-importar:not([disabled])")
        assert respuesta.value.status == 202, respuesta.value.text()
        assert _procesar_todo(self.ctx.boveda, self.ctx.semantica, proveedor,
                              self.ctx.encolador)


@pytest.fixture
def abrir(navegador, servidor_web, carga, ctx, actor, tmp_path):  # noqa: F811
    """Abre el modal de una carga; cada llamada es una visita nueva."""
    contextos, errores = [], []

    def _abrir(carga_id=carga["id"]):
        contexto = navegador.new_context(viewport={"width": 1280, "height": 900})
        contextos.append(contexto)
        pagina = contexto.new_page()
        pagina.set_default_timeout(8000)
        pagina.on("pageerror", lambda e: errores.append(str(e)))
        pantalla = Pantalla(pagina, ctx, tmp_path)

        def api(ruta):
            url = urlsplit(ruta.request.url)
            camino = url.path.removeprefix("/api")
            cuerpo = json.loads(ruta.request.post_data or "{}")
            pantalla.pedidos.append((ruta.request.method, camino, cuerpo))
            try:
                if camino in pantalla.fallar:
                    status, mensaje = pantalla.fallar[camino]
                    salida = {"error": "forzado", "mensaje": mensaje}
                else:
                    status, salida = ruteo.despachar(
                        ruta.request.method, camino, cuerpo, dict(parse_qsl(url.query)),
                        actor("admin"), ctx)
                    ctx.boveda.commit()
                    ctx.semantica.commit()
            except ErrorApi as error:
                ctx.boveda.rollback()
                ctx.semantica.rollback()
                status, salida = error.status, error.como_dict()
            ruta.fulfill(status=status, content_type="application/json",
                         body=json.dumps(salida, default=str))

        pagina.route("**/api/**", api)
        pagina.route(f"{servidor_web}/prueba-ingesta.html", lambda ruta: ruta.fulfill(
            content_type="text/html", body=SERVIDOR.replace("CARGA_ID", str(carga_id))))
        pagina.goto(f"{servidor_web}/prueba-ingesta.html")
        pagina.wait_for_function("window.listo === true")
        return pantalla

    yield _abrir
    for contexto in contextos:
        contexto.close()
    assert not errores, errores


@pytest.fixture
def pantalla(abrir):
    return abrir()


@pytest.fixture
def panelistas(ctx):
    """Dos que ya existen: con ellos la carga no pide base legal."""
    ids = [str(personas.alta(ctx.boveda, {
        "persona": {"nombre": nombre, "email": f"{nombre.lower()}@ej.uy"},
        "consentimientos": consentimientos("contacto_participacion", "uso_semantico"),
    })["id_persona"]) for nombre in ("Ana", "Beto")]
    ctx.boveda.commit()
    return ids


def _embebido(ctx):
    """`{(código, texto de la pregunta, texto embebido)}` del store semántico."""
    return {(f["codigo"], f["texto"], f["texto_embebido"]) for f in db.todas(
        ctx.semantica,
        """select p.codigo, p.texto, r.texto_embebido
             from respuesta r join pregunta p on p.id = r.pregunta_id""")}


# ════════════════════════════════════════════════════════════════════
#  DoD 1 · Sin texto frena, con nombre
# ════════════════════════════════════════════════════════════════════

FILAS = [["ana@ej.uy", "F", "40", "Fernet", "Vat 69"],
         ["beto@ej.uy", "M", "31", "Whisky", "Old Times"]]
COLUMNAS = ["MAIL", "GENERO", "EDAD", "P3", "P7"]


@pytest.mark.parametrize("como", [_xlsx, _csv])
def test_dos_columnas_sin_texto_frenan_con_sus_nombres(pantalla, como):
    pantalla.subir(COLUMNAS, FILAS, "P3", como)
    pantalla.identifica("MAIL", "email")
    # Un Excel nace con los textos vacíos: nada en rojo antes de intentarlo.
    assert pantalla.marcadas() == []

    # Hay otras completas, y antes con eso alcanzaba para seguir sin estas.
    pantalla.fila("GENERO").locator(".p-texto").fill("¿Con qué género se identifica?")
    pantalla.fila("P3").locator(".p-texto").fill(BEBIDA)
    pantalla.ingestar()

    assert "Falta el texto en: EDAD, P7." in pantalla.aviso()
    assert pantalla.marcadas() == ["EDAD", "P7"]
    sync_api.expect(pantalla.fila("P7").locator(".p-aviso")).to_have_text(
        "Falta el texto de la pregunta.")
    assert pantalla.ingestas() == []


def test_cada_salida_del_aviso_deja_de_exigir_el_texto(pantalla):
    pantalla.subir([*COLUMNAS, "NOTA"], [[*f, "x"] for f in FILAS], "P3")
    pantalla.identifica("MAIL", "email")
    pantalla.ingestar()
    assert "Falta el texto en: GENERO, EDAD, P3, P7, NOTA." in pantalla.aviso()

    pantalla.fila("P3").locator(".p-texto").fill(BEBIDA)
    pantalla.rol("EDAD", "(no guardar)")
    pantalla.rol("GENERO", "sexo")
    pantalla.fila("NOTA").locator(".p-quitar").click()
    # La marca se va al corregir, sin volver a apretar.
    assert pantalla.marcadas() == ["P7"]
    pantalla.ingestar()
    assert "Falta el texto en: P7." in pantalla.aviso()

    # Y vuelve si la fila vuelve a ser una pregunta.
    pantalla.rol("EDAD", "")
    assert pantalla.marcadas() == ["EDAD", "P7"]
    assert pantalla.ingestas() == []


def test_con_muchas_nombra_las_primeras_y_dice_cuantas_quedan(pantalla):
    columnas = [f"P{i}" for i in range(1, 31)]
    pantalla.subir(["MAIL", *columnas], [["ana@ej.uy", *("x" for _ in columnas)]])
    pantalla.identifica("MAIL", "email")
    pantalla.ingestar()
    assert "P19, P20 y 10 más." in pantalla.aviso()
    assert pantalla.marcadas() == columnas


def test_un_codigo_vacio_o_repetido_tambien_frena(pantalla):
    """Se descartaba igual que una sin texto; repetido, una columna pisaba a
    la otra."""
    pantalla.subir(["MAIL", "P1", "P2", "P3"], [["ana@ej.uy", "a", "b", "c"]])
    pantalla.identifica("MAIL", "email")
    for columna in ("P1", "P2", "P3"):
        pantalla.fila(columna).locator(".p-texto").fill(f"Pregunta {columna}")
    pantalla.fila("P1").locator(".p-codigo").fill("")
    pantalla.fila("P2").locator(".p-codigo").fill("P3")
    pantalla.ingestar()
    assert "Falta el código en: P1." in pantalla.aviso()
    assert "Código repetido: P3." in pantalla.aviso()
    assert pantalla.marcadas() == ["P1"]

    # Tampoco puede ser el de una columna que no está en la lista.
    pantalla.fila("P1").locator(".p-codigo").fill("P1")
    pantalla.fila("P2").locator(".p-codigo").fill("MAIL")
    pantalla.ingestar()
    assert "Código repetido: MAIL." in pantalla.aviso()
    assert pantalla.ingestas() == []


# ════════════════════════════════════════════════════════════════════
#  DoD 2 · Solo demográficas e identidad
# ════════════════════════════════════════════════════════════════════

def test_solo_demograficas_y_la_de_identidad_ingesta_sin_pedir_textos(
        pantalla, panelistas, ctx, proveedor):
    pantalla.subir(["ID", "GENERO", "NACIO", "INTERNO"],
                   [[panelistas[0], 1, "1984-05-02", "x"],
                    [panelistas[1], 2, "1991-11-20", "y"]], "GENERO")
    pantalla.identifica("ID", "id_persona")
    pantalla.rol("GENERO", "sexo")
    pantalla.fila("GENERO").locator(".p-opciones").fill("1=Femenino; 2=Masculino")
    pantalla.pagina.wait_for_selector(".p-mapeo-crudo >> text=1 · Femenino")
    pantalla.rol("NACIO", "fecha_nacimiento")
    pantalla.rol("INTERNO", "(no guardar)")

    pedido = pantalla.revisar()
    # Las demográficas no figuran como «no se declaró en la lista de
    # variables», que es donde caían cuando no viajaban.
    excluidas = pantalla.pagina.locator(
        "#ing-revision h4:has-text('Excluidas') + table tbody tr").all_inner_texts()
    assert [e.split("\t")[0] for e in excluidas] == ["INTERNO", "ID"]
    # La de identidad no es una variable; las opciones de las demás viajan.
    assert [(p["codigo"], p["texto"]) for p in pedido["preguntas"]] == [
        ("GENERO", ""), ("NACIO", ""), ("INTERNO", "")]
    assert pedido["preguntas"][0]["opciones"] == {"1": "Femenino", "2": "Masculino"}

    pantalla.confirmar(proveedor)
    completados = [personas.ficha(ctx.boveda, i)["persona"] for i in panelistas]
    assert [(p["sexo"], str(p["fecha_nacimiento"])) for p in completados] == [
        ("F", "1984-05-02"), ("M", "1991-11-20")]
    assert _embebido(ctx) == set()


def test_la_que_identifica_no_pide_texto_ni_viaja_aunque_se_elija_despues(
        pantalla, panelistas, ctx, proveedor):
    """La fila ya estaba en la lista: elegirla como identificadora tiene que
    alcanzar. Si viajara, su valor se embebería."""
    pantalla.subir(["ENTREVISTA", "CORREO", "P1"],
                   [["r-1", "ana@ej.uy", "Fernet"], ["r-2", "beto@ej.uy", "Whisky"]])
    pantalla.identifica("CORREO", "email")
    pantalla.pagina.select_option("#columna-respuesta", "ENTREVISTA")
    pantalla.fila("P1").locator(".p-texto").fill(BEBIDA)
    for columna in ("CORREO", "ENTREVISTA"):
        sync_api.expect(pantalla.fila(columna).locator(".p-aviso")).to_contain_text(
            "no necesita texto")

    pedido = pantalla.revisar()
    assert [p["codigo"] for p in pedido["preguntas"]] == ["P1"]
    assert pedido["columna_id"] == "CORREO" and pedido["columna_respuesta"] == "ENTREVISTA"
    pantalla.confirmar(proveedor)
    assert {e[:2] for e in _embebido(ctx)} == {("P1", BEBIDA)}
    assert not any("@" in texto or "r-1" in texto for *_, texto in _embebido(ctx))


def test_la_que_se_propuso_como_identificadora_no_se_pierde_al_elegir_otra(
        pantalla, panelistas, ctx, proveedor):
    """La propuesta mira cómo empieza el encabezado, y esta pregunta empieza
    con «id»: sin su fila, elegir la columna correcta la descartaba callada."""
    idea = "Identifique la marca que más consume"
    pantalla.subir([idea, "MAIL", "IDIOMA"], [["Vat 69", "ana@ej.uy", "es"]])
    assert pantalla.pagina.locator("#columna-id").input_value() == idea
    pantalla.identifica("MAIL", "email")
    pantalla.ingestar()
    assert "Falta el texto en: IDIOMA." in pantalla.aviso()
    pantalla.rol("IDIOMA", "(no guardar)")
    pantalla.revisar()
    pantalla.confirmar(proveedor)
    assert {e[2] for e in _embebido(ctx)} == {f"{idea} → Vat 69"}


def test_con_un_sav_la_que_identifica_tampoco_viaja(pantalla, panelistas, ctx, proveedor):
    """Un `.sav` trae el texto de todas, así que la fila del correo estaba
    completa: elegirla como identificadora después de cargar el archivo la
    dejaba viajar, y el correo se embebía."""
    pd, pyreadstat = pytest.importorskip("pandas"), pytest.importorskip("pyreadstat")
    archivo = pantalla.tmp_path / "ola.sav"
    pyreadstat.write_sav(
        pd.DataFrame({"NRO": ["1", "2"], "CONTACTO": ["ana@ej.uy", "beto@ej.uy"],
                      "P1": ["Fernet", "Whisky"]}),
        str(archivo), column_labels={"NRO": "Número de caso", "CONTACTO": "Contacto del panelista",
                                     "P1": BEBIDA})
    pantalla.pagina.set_input_files("#archivo", str(archivo))
    pantalla.pagina.wait_for_function(
        "[...document.querySelectorAll('.p-codigo')].some((c) => c.value === 'P1')")
    pantalla.identifica("CONTACTO", "email")
    # Un `.sav` puede tener una fila para la del número: tampoco es pregunta.
    if "NRO" in [v[0] for v in pantalla.variables()]:
        pantalla.rol("NRO", "(no guardar)")

    pedido = pantalla.revisar()
    assert "CONTACTO" not in [p["codigo"] for p in pedido["preguntas"]]
    pantalla.confirmar(proveedor)
    assert {e[2] for e in _embebido(ctx)} == {f"{BEBIDA} → Fernet", f"{BEBIDA} → Whisky"}


# ════════════════════════════════════════════════════════════════════
#  DoD 3 · El encabezado largo es el texto
# ════════════════════════════════════════════════════════════════════

def test_los_encabezados_largos_se_proponen_como_texto(
        pantalla, panelistas, ctx, proveedor):
    pantalla.subir(["ID", BEBIDA, "Response ID", MARCA, "P2"],
                   [[panelistas[0], "Fernet", "r-1", "Vat 69", "Sí"],
                    [panelistas[1], "Whisky", "r-2", "Old Times", "No"]])
    pantalla.identifica("ID", "id_persona")
    # Hasta tres palabras es un código y el texto se pide. `P2` es una columna
    # del archivo, así que la segunda propuesta la saltea.
    assert pantalla.variables() == [
        ("ID", "ID", ""), (BEBIDA, "P1", BEBIDA), ("Response ID", "Response ID", ""),
        (MARCA, "P3", MARCA), ("P2", "P2", "")]
    sync_api.expect(pantalla.pagina.locator("#resumen-archivo")).to_contain_text(
        "2 encabezado(s) se propusieron como texto")

    pantalla.ingestar()
    assert "Falta el texto en: Response ID, P2." in pantalla.aviso()
    pantalla.rol("Response ID", "(no guardar)")
    pantalla.fila("P2").locator(".p-texto").fill("¿Volvería a comprar?")
    # El código es editable, y sigue siendo el de su columna.
    pantalla.fila(MARCA).locator(".p-codigo").fill("MARCA")

    pedido = pantalla.revisar()
    # Solo se renombran las columnas de las preguntas.
    assert pedido["filas"][0] == {
        "ID": panelistas[0], "P1": "Fernet", "Response ID": "r-1",
        "MARCA": "Vat 69", "P2": "Sí"}
    assert pedido["preguntas"][0]["texto_original"] == BEBIDA

    pantalla.confirmar(proveedor)
    assert _embebido(ctx) == {
        ("P1", BEBIDA, f"{BEBIDA} → Fernet"), ("P1", BEBIDA, f"{BEBIDA} → Whisky"),
        ("MARCA", MARCA, f"{MARCA} → Vat 69"), ("MARCA", MARCA, f"{MARCA} → Old Times"),
        ("P2", "¿Volvería a comprar?", "¿Volvería a comprar? → Sí"),
        ("P2", "¿Volvería a comprar?", "¿Volvería a comprar? → No")}


def test_un_salto_de_linea_en_el_encabezado_no_corta_la_columna(
        pantalla, panelistas, ctx, proveedor):
    partido = "¿Qué bebida\nconsume  habitualmente?"
    pantalla.subir(["ID", partido, "Sí o\nno"], [[panelistas[0], "Fernet", "Sí"]])
    pantalla.identifica("ID", "id_persona")
    assert [v[1:] for v in pantalla.variables()] == [
        ("ID", ""), ("P1", BEBIDA), ("Sí o no", "")]
    pantalla.fila("Sí o\nno").locator(".p-texto").fill("¿Volvería a comprar?")
    pantalla.revisar()
    pantalla.confirmar(proveedor)
    assert {e[2] for e in _embebido(ctx)} == {
        f"{BEBIDA} → Fernet", "¿Volvería a comprar? → Sí"}


def test_dos_columnas_con_el_mismo_encabezado_son_dos_preguntas(
        pantalla, panelistas, ctx, proveedor):
    pantalla.subir(["ID", BEBIDA, BEBIDA], [[panelistas[0], "Fernet", "Vino"]])
    pantalla.identifica("ID", "id_persona")
    assert [v[1:] for v in pantalla.variables()] == [
        ("ID", ""), ("P1", BEBIDA), ("P2", f"{BEBIDA} (2)")]
    pantalla.revisar()
    pantalla.confirmar(proveedor)
    assert {(e[0], e[2]) for e in _embebido(ctx)} == {
        ("P1", f"{BEBIDA} → Fernet"), ("P2", f"{BEBIDA} (2) → Vino")}


def test_un_encabezado_que_pide_un_dato_personal_se_avisa(pantalla):
    """Con el texto ya propuesto, confirmar sin mirar lo embebería."""
    nombre = "¿Cuál es su nombre completo?"
    pantalla.subir(["ID", nombre, BEBIDA], [["1", "Ana Paz", "Fernet"]])
    aviso = pantalla.fila(nombre).locator(".p-aviso")
    sync_api.expect(aviso).to_contain_text("Parece un dato personal")
    sync_api.expect(pantalla.fila(BEBIDA).locator(".p-aviso")).not_to_contain_text(
        "dato personal")
    pantalla.rol(nombre, "nombre")
    assert aviso.count() == 0


def test_la_calidad_sigue_a_la_fila_con_el_codigo_editado(pantalla):
    contacto = "¿Quiere dejar algún comentario final?"
    pantalla.subir(["ID", contacto, BEBIDA],
                   [[str(i), f"escribime a p{i}@ej.uy", "Fernet"] for i in range(5)])
    pantalla.fila(contacto).locator(".p-codigo").fill("COMENTARIO")
    excluir = pantalla.pagina.locator("#calidad-panel button", has_text="Excluir la variable")
    sync_api.expect(excluir).to_have_count(1)

    # Lo que no se embebe no tiene nada que corregir: ni una demográfica, ni
    # la columna que identifica. Al dejar de serlo, el hallazgo vuelve.
    pantalla.rol(contacto, "email")
    sync_api.expect(excluir).to_have_count(0)
    pantalla.rol(contacto, "")
    sync_api.expect(excluir).to_have_count(1)
    pantalla.pagina.select_option("#columna-id", contacto)
    sync_api.expect(excluir).to_have_count(0)
    pantalla.pagina.select_option("#columna-id", "ID")

    excluir.click()
    assert [v[0] for v in pantalla.variables()] == ["ID", BEBIDA]


def test_la_evidencia_de_consentimiento_encuentra_su_columna(
        pantalla, ctx, proveedor):
    """El paso 4 lista las columnas del archivo y las filas viajan con el
    código: si no se tradujera, nadie tendría consentimiento."""
    acepta = "¿Acepta que usemos sus respuestas en otros estudios?"
    correo = "¿Cuál es su correo electrónico de contacto?"
    pantalla.subir(["Nº", correo, acepta, BEBIDA],
                   [["1", "eva@ej.uy", "Sí", "Fernet"], ["2", "leo@ej.uy", "Sí", "Whisky"]])
    pantalla.identifica("Nº", "alias")
    pantalla.rol(correo, "email")
    pantalla.ingestar()
    pagina = pantalla.pagina
    pagina.wait_for_selector("#ing-alerta [data-siguiente-alta]")
    pagina.select_option("#cons-contacto-var", acepta)
    pagina.fill("#cons-contacto-valor", "Sí")
    pagina.select_option("#cons-contacto-version", VERSION)
    pagina.locator("#cons-misma").check()
    pagina.locator("#ing-alerta [data-siguiente-alta]").click()
    pagina.wait_for_selector("#confirmar-importar:not([disabled])")

    pedido = pantalla.ingestas()[-1]
    assert pedido["evidencia_consentimiento"]["uso_semantico"]["variable"] == "P2"
    # La demográfica viaja con su columna, no con un código.
    assert pedido["demograficas"] == {correo: "email"}
    pantalla.confirmar(proveedor)
    assert [p["email"] for p in db.todas(
        ctx.boveda, "select email from persona order by email")] == ["eva@ej.uy", "leo@ej.uy"]
    assert {e[2] for e in _embebido(ctx) if e[1] == BEBIDA} == {
        f"{BEBIDA} → Fernet", f"{BEBIDA} → Whisky"}
    assert not any("@" in e[2] for e in _embebido(ctx))


# ════════════════════════════════════════════════════════════════════
#  Las cargas siguientes de la misma encuesta
# ════════════════════════════════════════════════════════════════════

def _segunda_carga(ctx, carga):  # noqa: F811
    from panel_api import cargas

    encuesta = db.una(ctx.boveda, "select encuesta_id from carga where id = %s",
                      (carga["id"],))["encuesta_id"]
    fila = cargas.crear(ctx.boveda, "Segunda ola", encuesta_id=encuesta)
    ctx.boveda.commit()
    return fila["id"]


def test_la_segunda_carga_recupera_el_codigo_de_cada_pregunta(
        abrir, panelistas, ctx, proveedor, carga):  # noqa: F811
    """Todas las cargas de una encuesta escriben el mismo cuestionario y la
    última gana por código: con `P1` = «la primera columna», un archivo en
    otro orden escribía sus respuestas en la pregunta de al lado."""
    primera = abrir()
    primera.subir(["ID", BEBIDA, MARCA], [[panelistas[0], "Fernet", "Vat 69"]])
    primera.identifica("ID", "id_persona")
    # Un texto corregido a mano no impide reconocerla después.
    primera.fila(MARCA).locator(".p-texto").fill("Marca de whisky preferida")
    primera.revisar()
    primera.confirmar(proveedor)

    nueva = "¿Dónde compra habitualmente sus bebidas?"
    segunda = abrir(_segunda_carga(ctx, carga))
    segunda.subir(["ID", nueva, MARCA, BEBIDA],
                  [[panelistas[1], "Almacén", "Old Times", "Whisky"]])
    segunda.identifica("ID", "id_persona")
    assert segunda.variables() == [
        ("ID", "ID", ""), (nueva, "P3", nueva), (MARCA, "P2", MARCA), (BEBIDA, "P1", BEBIDA)]
    segunda.revisar()
    segunda.confirmar(proveedor)
    assert {(e[0], e[2]) for e in _embebido(ctx)} >= {
        ("P1", f"{BEBIDA} → Fernet"), ("P1", f"{BEBIDA} → Whisky"),
        ("P2", f"{MARCA} → Old Times"), ("P3", f"{nueva} → Almacén")}


def test_si_no_se_pueden_leer_las_guardadas_no_se_inventa_un_codigo(pantalla, carga):  # noqa: F811
    """«No se pudo leer» no es «no tiene ninguna»: un `P1` podría pisar una.
    Y volver a elegir el mismo archivo, que es lo que el aviso pide, reintenta."""
    pantalla.fallar[f"/cargas/{carga['id']}/preguntas"] = (503, "La base está ocupada.")
    pantalla.subir(["ID", BEBIDA, "P1"], [["1", "Fernet", "Sí"]])
    assert pantalla.variables() == [
        ("ID", "ID", ""), (BEBIDA, BEBIDA, BEBIDA), ("P1", "P1", "")]
    aviso = pantalla.aviso()
    assert "La base está ocupada." in aviso and "Volvé a elegir el archivo" in aviso

    pantalla.fallar.clear()
    pantalla.subir(["ID", BEBIDA, "P1"], [["1", "Fernet", "Sí"]])
    assert pantalla.variables() == [
        ("ID", "ID", ""), (BEBIDA, "P2", BEBIDA), ("P1", "P1", "")]
    assert pantalla.pagina.locator("#ing-alerta .alert").count() == 0


def test_sin_encabezados_largos_no_se_consulta_nada(pantalla):
    pantalla.subir(COLUMNAS, FILAS, "P3")
    assert not [r for _, r, _ in pantalla.pedidos if r.endswith("/preguntas")]
    assert pantalla.variables() == [(c, c, "") for c in COLUMNAS]


def test_el_mismo_archivo_sigue_siendo_un_archivo_repetido(
        abrir, panelistas, ctx, proveedor, carga):  # noqa: F811
    """La huella sale de las filas que viajan: renombrarlas no puede volver
    distinto a un archivo que es el mismo."""
    for carga_id in (carga["id"], _segunda_carga(ctx, carga)):
        vista = abrir(carga_id)
        vista.subir(["ID", BEBIDA, "Nota interna"], [[panelistas[0], "Fernet", "x"]])
        vista.identifica("ID", "id_persona")
        vista.rol("Nota interna", "(no guardar)")
        vista.revisar()
        if carga_id == carga["id"]:
            assert vista.pagina.locator("#confirmar-repetido").count() == 0
            vista.confirmar(proveedor)
    assert vista.pagina.locator("#confirmar-repetido").count() == 1
