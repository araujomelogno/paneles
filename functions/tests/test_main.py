"""El contrato entre el código y el deploy.

Hay una clase de falla que no se ve en ninguna prueba de lógica y que en
producción se disfraza de otra cosa: un secreto que está en Secret Manager
pero que la función **no declara**. `firebase deploy` solo monta los que
figuran en `SECRETOS`, así que el runtime no lo ve, y como todos los módulos
de este sistema se degradan de forma visible cuando falta una credencial, el
síntoma es «no hay token configurado» **justo después de haberlo cargado**.

Eso pasó de verdad con los secretos de la Fase 4: estaban guardados, el deploy
salió bien, y la pantalla de WhatsApp decía que faltaban. Estas pruebas son
para que no vuelva a pasar en silencio.
"""

import pathlib
import re

import pytest

RAIZ = pathlib.Path(__file__).resolve().parents[2]
FUENTES = sorted((RAIZ / "functions" / "panel_api").glob("*.py"))

# Lo que el código lee del entorno y **no** es un secreto: nombres de
# proveedor, modelos y dimensiones. Van en `functions/.env`, no en Secret
# Manager, y por eso no tienen que estar declarados en `SECRETOS`.
#
# La lista es explícita a propósito. Si alguien agrega una variable nueva, la
# prueba falla y hay que decidir de qué lado va, que es exactamente la
# decisión que se saltea cuando esto no se chequea.
NO_SON_SECRETOS = frozenset({
    "EMBEDDINGS_PROVEEDOR", "EMBEDDINGS_MODELO", "EMBEDDINGS_DIMS",
    "RERANKER_PROVEEDOR", "RERANKER_MODELO",
    "VERIFICACION_PROVEEDOR", "CLAUDE_MODELO",
    # R-TEM — la propuesta de temáticas: proveedor, modelo y espera. Por
    # defecto son los de la verificación; la clave es `CLAUDE_API_KEY`.
    "TEMATICAS_PROVEEDOR", "TEMATICAS_MODELO", "TEMATICAS_TIEMPO_S",
    "PADRON_USUARIOS",
    # R6.1.a — el interruptor del doble de credenciales, igual que
    # `PADRON_USUARIOS`: dice qué implementación usar, no qué clave.
    "CREDENCIALES_PORTAL",
    # PEDIDO R1 — la *web API key* del proyecto. Es pública por diseño (está
    # en la configuración del frontend) y en Secret Manager solo agregaba una
    # vía de falla: un placeholder que nadie podía ver en un `describe`.
    "WEB_API_KEY",
    # ── Ingesta diferida ──
    # El interruptor del doble de la cola, mismo caso que los dos de arriba.
    "ENCOLADOR_TAREAS",
    # Perillas de rendimiento, no credenciales: cuántas filas entran en un
    # lote, en qué región y en qué cola. Lo que sí cambia entre ambientes y
    # va declarado es `TAREAS_URL` y `TAREAS_CUENTA`, sin las cuales nadie
    # toma los lotes.
    "INGESTA_FILAS_POR_LOTE", "TAREAS_COLA", "TAREAS_REGION",
    # D78 — cuántas personas procesa cada lote del borrado de una carga.
    "BORRADO_PERSONAS_POR_LOTE",
    # Las pone el runtime de Cloud Functions solo. Declararlas como secreto
    # no solo sobra: `firebase deploy` fallaría pidiendo que existan en
    # Secret Manager.
    "GCLOUD_PROJECT", "GOOGLE_CLOUD_PROJECT",
    # R4.3 — el nombre del proveedor no es secreto; su clave sí, y esa es
    # `DESAFIO_SECRETO`, que va declarada.
    "DESAFIO_PROVEEDOR",
    # R4.3 — idem: `log`, `ninguno` o `workspace`, no una credencial.
    "VERIFICACION_ENVIO_PROVEEDOR",
    # ── R-MAIL ── a dónde y como quién se conecta el SMTP de Workspace. La
    # credencial es `SMTP_PASSWORD`, que sí va declarada; el resto es
    # configuración y va en `functions/.env`.
    "SMTP_HOST", "SMTP_PORT", "SMTP_USUARIO", "SMTP_REMITENTE",
    "SMTP_REPLY_TO", "SMTP_TIEMPO_S", "SMTP_PRESUPUESTO_S",
    # R-MAIL.2 — la señal explícita del modo desarrollo. Va en el `.env` de
    # una máquina de desarrollo y **nunca** en el desplegado (y aunque
    # estuviera, `K_SERVICE` la anula).
    "ENVIO_MODO_DESARROLLO",
    # Las pone el runtime (Cloud Run) o el emulador, igual que GCLOUD_PROJECT.
    "K_SERVICE", "FUNCTIONS_EMULATOR",
    # ── R-VER ── perillas de la verificación por lotes y el interruptor del
    # modo de depuración. Ninguna es una credencial.
    "VERIFICACION_LOTE", "VERIFICACION_CONCURRENCIA",
    "VERIFICACION_PRESUPUESTO_S", "VERIFICACION_PROFUNDIDAD_MAX",
    "VERIFICACION_DEPURACION", "VERIFICACION_DEPURACION_DIAS",
    # ── R-CS ── el `input_type` del criterio (se cambia sin redesplegar, A5),
    # las tarifas con que se estima y se registra el costo, y las perillas
    # de la consulta completa. Ninguna es una credencial; la que cambia
    # entre ambientes y va declarada es `TAREAS_CONSULTA_URL`.
    "EMBEDDINGS_TIPO_CONSULTA",
    "COSTO_CLAUDE_ENTRADA_USD_MTOK", "COSTO_CLAUDE_SALIDA_USD_MTOK",
    "COSTO_RERANK_USD_MTOK", "COSTO_EMBEDDING_USD_MTOK",
    "CONSULTA_UNIDADES_POR_LOTE", "CONSULTA_PRESUPUESTO_MAXIMO_USD",
    "TAREAS_CONSULTA_COLA",
    # D72 — hasta cuántas respuestas el recall sin filtro es exacto. Es una
    # decisión de operación (latencia contra exactitud), no una credencial.
    "RECALL_EXACTO_HASTA",
    # D90 · R-COMP.1 — debajo de cuántos casos una base del cruce es chica.
    # Es una decisión de investigación (30, 50, 100), no una credencial.
    "COMPOSICION_BASE_CHICA",
    # R-ALC (D97) — la región de la cuenta de Alchemer (o su URL completa) y
    # el nombre del parámetro del panelista. Las credenciales sí van
    # declaradas: `ALCHEMER_API_TOKEN` y `ALCHEMER_API_SECRET`.
    "ALCHEMER_REGION", "ALCHEMER_API_URL", "ALCHEMER_PARAMETRO",
    # D99 · R-ALB.3 — cuánto se espera a Alchemer en una llamada.
    "ALCHEMER_TIEMPO_S",
    # D100 · R-AUD.3 — desde cuántas personas el agregado va en segundo plano.
    "AUDIENCIA_DIFERIDA_DESDE",
    # D101 · R-ENV.2 — después de cuántos minutos sin progreso un trabajo está trabado.
    "TRABAJO_TRABADO_MINUTOS",
    # D102 · R-CON.3 — desde cuántos puntos una categoría de la muestra se
    # aparta del segmento.
    "COMPOSICION_UMBRAL_DIFERENCIA_PP",
    # D105 · R-SEG.4 — cuántos envíos de prueba por mensaje y por día.
    "MENSAJE_PRUEBAS_POR_DIA",
    # D106 — cuánto vale el segmento guardado de una consulta (120 min).
    "CONSULTA_SEGMENTO_VIGENCIA_MIN",
    # R-WA.5 (D98) — cuánto se conserva lo de afuera y el aviso crudo. Son
    # plazos de conservación, no credenciales.
    "WHATSAPP_CONSERVAR_AFUERA_DIAS", "WHATSAPP_CONSERVAR_AVISO_DIAS",
})


def _secretos_declarados():
    """`SECRETOS` de `main.py`, leído del archivo.

    Se lee el texto en vez de importar `main`: importarlo arrastra
    `firebase_functions` y `firebase_admin`, que no hacen falta para
    comprobar una lista.
    """
    texto = (RAIZ / "functions" / "main.py").read_text(encoding="utf-8")
    bloque = re.search(r"SECRETOS = \[(.*?)\n\]", texto, re.S)
    assert bloque, "no se encontró la lista SECRETOS en main.py"
    return set(re.findall(r'"([A-Z_]+)"', bloque.group(1)))


def _variables_leidas():
    """Toda variable de entorno que lee `panel_api`."""
    leidas = set()
    for fuente in FUENTES:
        texto = fuente.read_text(encoding="utf-8")
        leidas |= set(re.findall(
            r'(?:os\.environ|entorno|environ)\.get\(\s*"([A-Z_]+)"', texto))
    return leidas


def test_todo_secreto_que_el_codigo_lee_esta_declarado_en_main():
    """El que falta no rompe el deploy: hace que el sistema se comporte como
    si la credencial no existiera. Es la falla más difícil de diagnosticar de
    todas las que este repo puede tener."""
    sin_declarar = _variables_leidas() - NO_SON_SECRETOS - _secretos_declarados()
    assert not sin_declarar, (
        f"{sorted(sin_declarar)} se lee(n) del entorno y no está(n) en "
        f"SECRETOS de functions/main.py. Sin declararlo, `firebase deploy` no "
        f"lo monta y el runtime lo ve vacío aunque esté en Secret Manager. "
        f"Si no es un secreto, agregalo a NO_SON_SECRETOS."
    )


def test_no_se_declara_un_secreto_que_nadie_lee():
    """Al revés: `firebase deploy` **falla** si declara un secreto que no
    existe en Secret Manager, así que cada nombre de más obliga a crear un
    secreto que no sirve para nada."""
    de_mas = _secretos_declarados() - _variables_leidas()
    assert not de_mas, (
        f"{sorted(de_mas)} está(n) declarado(s) en SECRETOS y nadie lo(s) lee. "
        f"Cada uno tiene que existir en Secret Manager o el deploy falla."
    )


@pytest.mark.parametrize("variable", sorted(NO_SON_SECRETOS))
def test_lo_que_no_es_secreto_tiene_un_default_usable(variable):
    """Una variable de configuración sin default convierte un `.env`
    incompleto en un 500 en la primera request que la necesite.

    Valen las dos formas que el código usa: el segundo argumento de `.get()`
    y el `or` que sigue. La segunda es la habitual acá porque además
    normaliza la cadena vacía, que es lo que deja un secreto cargado sin
    valor.
    """
    # `.get("X", …)` → hay default. `.get("X") or …` → también.
    patron = re.compile(rf'\.get\(\s*"{variable}"\s*(?:,[^)]*)?\)(\s*or\b)?')
    encontrados = 0
    for fuente in FUENTES:
        texto = fuente.read_text(encoding="utf-8")
        for coincidencia in patron.finditer(texto):
            encontrados += 1
            tiene_segundo_argumento = "," in coincidencia.group(0)
            tiene_or = bool(coincidencia.group(1))
            assert tiene_segundo_argumento or tiene_or, (
                f"{fuente.name}: `{variable}` se lee sin valor por defecto "
                f"—ni segundo argumento de `.get()` ni `or`—, así que un "
                f"`.env` sin esa línea la deja en `None`.")
    assert encontrados, f"`{variable}` no se lee en ningún lado: sobra de la lista."


# ── El enlace del formulario público ─────────────────────────────────

def test_la_url_de_la_landing_coincide_con_el_rewrite_de_hosting():
    """La pantalla de Inscripciones muestra el enlace del formulario público
    para repartirlo. Lo arma como `<origen>/inscribirse`, y esa ruta existe
    **solo** por un rewrite de `firebase.json`.

    Si alguien cambia el rewrite, el enlace sigue mostrándose y empieza a dar
    404 sin que nada falle: la pantalla no tiene forma de saberlo.
    """
    import json

    hosting = json.loads(
        (RAIZ / "firebase.json").read_text(encoding="utf-8"))["hosting"]
    rutas = {r["source"] for r in hosting.get("rewrites", [])}

    pagina = (RAIZ / "web" / "public" / "js" / "paginas"
              / "inscripciones.js").read_text(encoding="utf-8")
    usadas = set(re.findall(r"window\.location\.origin\}(/[a-z-]+)", pagina))

    assert usadas, "la pantalla ya no arma la URL del formulario público"
    assert usadas <= rutas, (
        f"la pantalla enlaza a {sorted(usadas - rutas)} y firebase.json no "
        f"reescribe esa ruta: en producción va a dar 404.")


def test_la_copia_demo_tambien_resuelve_la_landing():
    """`python3 -m http.server` no hace rewrites, así que la copia demo sirve
    el archivo también como `inscribirse/index.html`. Sin eso el enlace de la
    pantalla está roto justo donde se toman las capturas."""
    script = (RAIZ / "docs" / "manual" / "preparar_demo.sh").read_text(
        encoding="utf-8")
    assert "inscribirse/index.html" in script, (
        "preparar_demo.sh ya no deja `/inscribirse` resoluble en la copia.")


# ── PEDIDO R1 · Nombres que Firebase no deja cargar ──────────────────

# Los prefijos que `firebase-tools` rechaza en una variable de entorno o un
# secreto de una función (`functions/env.js`: RESERVED_PREFIXES). Con uno de
# éstos, `firebase functions:secrets:set` falla y `firebase deploy` no
# acepta el `.env`: el valor real no llega nunca.
PREFIJOS_RESERVADOS = ("FIREBASE_", "X_GOOGLE_", "EXT_", "KIT_")


def test_ninguna_variable_usa_un_prefijo_reservado_por_firebase():
    """Pasó con `FIREBASE_WEB_API_KEY`: el `secrets:set` falló, en la función
    quedó el placeholder `AIza...` y nadie pudo entrar al portal, con el
    síntoma de «contraseña incorrecta». Un nombre así no se puede cargar
    nunca, así que tiene que fallar acá, no en producción."""
    reservadas = sorted(
        v for v in (_variables_leidas() | _secretos_declarados())
        if v.startswith(PREFIJOS_RESERVADOS))
    assert not reservadas, (
        f"{reservadas} empieza(n) con un prefijo que Firebase reserva "
        f"({', '.join(PREFIJOS_RESERVADOS)}): ni `.env` ni Secret Manager lo "
        f"aceptan. Cambiale el nombre.")


def test_la_web_api_key_no_es_un_secreto_y_figura_en_el_env_de_ejemplo():
    """PEDIDO R1 — es una variable común, visible, y el `.env.ejemplo` dice
    cuál es: lo que no está en el ejemplo no lo configura nadie."""
    assert "WEB_API_KEY" not in _secretos_declarados()
    assert "FIREBASE_WEB_API_KEY" not in _secretos_declarados()
    ejemplo = (RAIZ / "functions" / ".env.ejemplo").read_text(encoding="utf-8")
    assert re.search(r"(?m)^WEB_API_KEY=", ejemplo)
