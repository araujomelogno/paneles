"""Fixtures de las pruebas.

Corren contra un Postgres real (no hay dobles de la base): el dedup, el gate
de consentimiento y la cascada dependen de índices únicos, de `on delete
cascade` y de pgvector, así que probarlos contra un fake no probaría nada.

`scripts/pg_pruebas.sh` levanta el cluster y exporta DSN_BOVEDA y DSN_SEMANTICA.
Sin esas variables, las pruebas que necesitan base se saltean; las que no
(auditoría de PII sobre el DDL, ruteo) corren igual.
"""

import os
import pathlib
import sys

import pytest

RAIZ = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(RAIZ / "functions"))

# R6.1.a — a dónde apunta el enlace para fijar la contraseña. En producción
# es una variable del entorno declarada en `SECRETOS`; acá se define para que
# las pruebas corran contra el mismo código que corre allá, en vez de
# inyectarle un armador de enlaces a cada llamada y dejar sin probar la
# función que de verdad arma el enlace.
os.environ.setdefault("PORTAL_URL", "https://portal.ejemplo.invalid")

# R-MAIL.2 — las pruebas corren como una máquina de desarrollo: sin proveedor
# de envío, el código y el enlace vuelven en la respuesta. Es la señal
# **explícita** que exige el modo desarrollo; las pruebas que verifican que
# sin ella no hay atajo la apagan con `monkeypatch`.
os.environ.setdefault("ENVIO_MODO_DESARROLLO", "1")

TABLAS_BOVEDA = [
    "alta_en_revision", "persona_borrada", "canje", "puntos_movimiento",
    "objetivo_composicion", "participacion", "encuesta", "consentimiento",
    "membresia", "alias_origen", "panel", "persona", "catalogo_premio",
    # Fase 2
    "consulta_guardada", "usuario_auditoria", "reidentificacion",
    # Fase 3
    "umbral_fatiga", "bono_puntos", "texto_consentimiento", "inscripcion",
    "carga", "atributo_auditoria",
    # Fase 4. `preferencia_canal` cascadea desde `persona`, pero
    # `verificacion_contacto` no tiene FK a nadie: sin truncarla, el límite
    # de códigos por destino se agota entre pruebas.
    "verificacion_contacto", "preferencia_canal",
    # Ingesta diferida. `ingesta_lote` cascadea desde el trabajo, pero sin
    # truncar el trabajo cada prueba vería las cargas de las anteriores.
    "ingesta_trabajo",
    # R-MAIL — el registro de envíos; sin truncarlo, una prueba vería los
    # correos de las anteriores.
    "envio_correo",
    # R-CS — las ejecuciones de consulta; `consulta_lote` cascadea.
    "consulta_ejecucion",
    # R-TEM — el vocabulario de temáticas no cascadea desde la carga (la
    # temática sobrevive a sus cargas, a propósito): sin truncarlo, una
    # prueba vería las temáticas de las anteriores.
    "tematica",
    # R-TEM.7 — las áreas no cascadean desde la temática (es al revés), y el
    # registro de cambios no tiene FK a nadie.
    "area_tematica", "taxonomia_cambio", "carga_borrado", "cliente",
    # D81 — la auditoría de los estudios borrados no cascadea desde nada.
    "encuesta_borrado",
    # D85 — los mensajes y su registro cascadean desde la encuesta, pero se
    # nombran para que el truncate no dependa de eso.
    "envio", "encuesta_mensaje", "encuesta_estado_cambio",
    # D88 / D90 — la auditoría de los canales de una carga y los pasos de la
    # audiencia de una encuesta cascadean, pero se nombran por lo mismo.
    "carga_canal_registro", "encuesta_audiencia_agregado",
    # D92 — el registro de las limpiezas de cargas provisorias no tiene FK.
    "limpieza_provisoria",
    # D96 a D98 — la lista de fechas completadas, el cuestionario de Alchemer
    # y la bandeja de WhatsApp. Los avisos crudos y los estados no tienen FK.
    "encuesta_fecha_completada", "alchemer_cuestionario", "whatsapp_aviso",
    "whatsapp_entrante", "whatsapp_estado", "whatsapp_exportacion",
    # D99 — el catálogo de Alchemer y sus sincronizaciones.
    "alchemer_encuesta", "alchemer_sincronizacion", "alchemer_sincronizacion_pagina",
    # D100 — el agregado de audiencia en segundo plano.
    "audiencia_trabajo",
    # D101 — quién reanudó o cerró un trabajo trabado.
    "ingesta_intervencion",
    # D104 / D105 — envíos de prueba, números sin WhatsApp y exportaciones de
    # un lanzamiento. Cascadean desde el mensaje o la persona, pero se nombran
    # para que el truncate no dependa de eso.
    "envio_prueba", "celular_sin_whatsapp", "envio_exportacion",
    # D106 — el segmento guardado de una ejecución. Cascadea desde la
    # ejecución y la persona; se nombra por lo mismo.
    "consulta_segmento",
]

# R3.14 — el catálogo de atributos **no** se trunca: `sexo`, `localidad`,
# `tramo_etario` y `edad` los siembra la migración y el sistema los da por
# existentes. Lo que sí se limpia entre pruebas son los atributos que una
# prueba haya definido, para que no se filtren a la siguiente.
CLAVES_DEL_NUCLEO = ("sexo", "localidad", "tramo_etario", "edad")
TABLAS_SEMANTICA = ["respuesta", "pregunta", "individuo", "cuestionario",
                    # R-HIS (D95) — el historial por carga; cascadea, pero
                    # se nombra para que el truncate no dependa de eso.
                    "respuesta_carga",
                    # R-VER.10 — las capturas del modo de depuración.
                    "verificacion_captura",
                    # R-CS — los veredictos de las ejecuciones completas.
                    "veredicto_unidad",
                    # R-UE — las unidades de evidencia. Un `truncate` no
                    # dispara el trigger que borra las huérfanas, así que sin
                    # esto cada prueba vería los vectores de las anteriores.
                    "unidad_evidencia"]

VERSION_TEXTO = "consentimiento-2026-01"

# R5.7.d — desde la Fase 5 la base rechaza otorgar una finalidad sin una
# versión **activa** en `texto_consentimiento`. Las pruebas que simulan una
# carga de campo declaran su propia versión ("la evidencia está en el archivo,
# con este texto"), y en producción esa versión tendría que estar publicada
# antes de ingestar: es justamente lo que hace demostrable al consentimiento.
#
# Así que la fixture las publica. La lista es explícita a propósito: una
# versión nueva en una prueba tiene que pasar por acá, que es el mismo trámite
# que tendría en producción.
VERSIONES_DE_PRUEBA = (
    VERSION_TEXTO,
    "consentimiento-2026-02",          # una segunda versión, para el versionado
    "consentimiento-campo-2026-09",    # ingesta de un .sav con evidencia
    "consentimiento-omnibus-2026-08",  # carga de terceros sin panel
    "campo-2026-09",
)


def _conectar(dsn):
    import psycopg
    from psycopg.rows import dict_row

    return psycopg.connect(dsn, row_factory=dict_row, autocommit=False)


@pytest.fixture(scope="session")
def dsn_boveda():
    dsn = os.environ.get("DSN_BOVEDA")
    if not dsn:
        pytest.skip("Sin DSN_BOVEDA: correr `source scripts/pg_pruebas.sh` primero.")
    return dsn


@pytest.fixture(scope="session")
def dsn_semantica():
    dsn = os.environ.get("DSN_SEMANTICA")
    if not dsn:
        pytest.skip("Sin DSN_SEMANTICA: correr `source scripts/pg_pruebas.sh` primero.")
    return dsn


@pytest.fixture
def conn_boveda(dsn_boveda):
    conn = _conectar(dsn_boveda)
    with conn.cursor() as cur:
        # `persona_atributo` se vacía solo: el truncate de `persona` cascadea
        # por la FK.
        cur.execute(f"truncate {', '.join(TABLAS_BOVEDA)} restart identity cascade")
        cur.execute(
            "delete from atributo_demografico where clave <> all(%s)",
            (list(CLAVES_DEL_NUCLEO),))
        # R5.7.d — desde la Fase 5 la base rechaza otorgar una finalidad sin
        # una versión activa en `texto_consentimiento`. El truncate se lleva
        # los textos, así que se vuelven a publicar acá: en producción es una
        # precondición del alta, y las pruebas tienen que correr contra el
        # mismo mundo.
        cur.execute(
            """
            insert into texto_consentimiento (finalidad, version, cuerpo)
            select f.codigo, v.version,
                   'Texto de prueba para ' || f.codigo || '.'
              from finalidad_consentimiento f,
                   unnest(%s::text[]) as v(version)
             where f.requiere_texto
            on conflict (finalidad, version) do nothing
            """,
            (list(VERSIONES_DE_PRUEBA),))
    conn.commit()
    yield conn
    conn.rollback()
    conn.close()


@pytest.fixture
def conn_semantica(dsn_semantica):
    """Conexión al store semántico. Las fixtures se llaman `conn_*` porque son
    conexiones, y así no tapan al módulo `panel_api.semantica`."""
    conn = _conectar(dsn_semantica)
    with conn.cursor() as cur:
        cur.execute(f"truncate {', '.join(TABLAS_SEMANTICA)} restart identity cascade")
    conn.commit()
    yield conn
    conn.rollback()
    conn.close()


@pytest.fixture
def proveedor():
    """El doble sin red, **en la misma dimensión que el proveedor real**.

    Si acá dijera otra cosa que `DIMS_POR_DEFECTO`, las pruebas insertarían
    vectores que la columna no acepta —o peor, aceptarían los que producción
    rechazaría— y no estarían probando el sistema que se despliega.
    """
    from panel_api.embeddings import DIMS_POR_DEFECTO, Deterministico

    return Deterministico(dims=DIMS_POR_DEFECTO)


def consentimientos(*finalidades):
    return [
        {"finalidad": f, "version_texto": VERSION_TEXTO}
        for f in (finalidades or ("contacto_participacion",))
    ]


@pytest.fixture
def alta_basica():
    """Fabrica el cuerpo de un alta con consentimiento, para no repetirlo."""

    def _alta(**campos):
        finalidades = campos.pop("finalidades", ("contacto_participacion",))
        cuerpo = {
            "persona": campos,
            "consentimientos": consentimientos(*finalidades),
        }
        for clave in ("origen", "id_en_origen", "panel_id"):
            if clave in campos:
                cuerpo[clave] = campos.pop(clave)
        return cuerpo

    return _alta


# ════════════════════════════════════════════════════════════════════
#  Fase 2
# ════════════════════════════════════════════════════════════════════

class ContextoDePrueba:
    """Un `Contexto` de mentira, con la misma superficie que el de verdad.

    La conexión al store semántico se entrega perezosamente y se registra si
    se entregó: eso es lo que deja comprobar la garantía de R2.4 —una
    consulta puramente demográfica no abre el store semántico— sin tener que
    espiar a psycopg.
    """

    def __init__(self, conn_boveda, conn_semantica, embeddings,
                 reranker=None, verificador=None, padron=None,
                 credenciales=None, origen=None, encolador=None):
        self.boveda = conn_boveda
        self.cfg = None
        self.origen = origen
        self.embeddings = embeddings
        self._semantica = conn_semantica
        self.abrio_semantica = False
        self._reranker = reranker
        self._verificador = verificador
        self._padron = padron
        self._credenciales = credenciales
        self._encolador = encolador

    @property
    def semantica(self):
        self.abrio_semantica = True
        return self._semantica

    @property
    def reranker(self):
        from panel_api import reranker as mod

        if self._reranker is None:
            self._reranker = mod.Lexico()
        return self._reranker

    @property
    def verificador(self):
        from panel_api import verificacion as mod

        if self._verificador is None:
            self._verificador = mod.Lexico()
        return self._verificador

    # R-TEM — sin red: por defecto no hay proponente y la propuesta vuelve
    # vacía con su aviso, que es justamente el camino que no bloquea la
    # carga. Las pruebas de temáticas asignan un doble.
    _proponente_tematicas = None

    @property
    def proponente_tematicas(self):
        from panel_api import tematicas

        if self._proponente_tematicas is None:
            self._proponente_tematicas = tematicas.NoDisponible(
                "sin proponente en las pruebas")
        return self._proponente_tematicas

    @proponente_tematicas.setter
    def proponente_tematicas(self, proponente):
        self._proponente_tematicas = proponente

    @property
    def padron(self):
        from panel_api import usuarios

        if self._padron is None:
            self._padron = usuarios.PadronEnMemoria()
        return self._padron

    @property
    def credenciales(self):
        from panel_api import credenciales as mod

        if self._credenciales is None:
            self._credenciales = mod.CredencialesEnMemoria()
        return self._credenciales

    @property
    def encolador(self):
        from panel_api import diferida

        if self._encolador is None:
            self._encolador = diferida.EncoladorEnMemoria()
        return self._encolador

    _encolador_alchemer = None
    _encolador_audiencia = None

    @property
    def encolador_audiencia(self):
        from panel_api import diferida

        if self._encolador_audiencia is None:
            self._encolador_audiencia = diferida.EncoladorEnMemoria()
        return self._encolador_audiencia

    @property
    def encolador_alchemer(self):
        from panel_api import diferida

        if self._encolador_alchemer is None:
            self._encolador_alchemer = diferida.EncoladorEnMemoria()
        return self._encolador_alchemer


@pytest.fixture
def ctx(conn_boveda, conn_semantica, proveedor):
    """Contexto con los dos stores y los proveedores sin red.

    Reranker y verificador son los léxicos: la Fase 2 se prueba sin llamar a
    Voyage ni a la API de Claude, y con resultados determinísticos.
    """
    return ContextoDePrueba(conn_boveda, conn_semantica, proveedor)


@pytest.fixture
def ctx_solo_boveda(conn_boveda, proveedor):
    """Contexto cuyo store semántico explota si alguien lo toca.

    Es la prueba de R2.4 en su forma más directa: si la consulta demográfica
    abriera el store semántico, el test falla con una excepción y no con una
    aserción sutil.
    """

    class SinSemantica(ContextoDePrueba):
        @property
        def semantica(self):
            raise AssertionError(
                "Una consulta puramente demográfica no debe tocar el store "
                "semántico (R2.4)."
            )

    return SinSemantica(conn_boveda, None, proveedor)


@pytest.fixture
def padron():
    from panel_api import usuarios

    return usuarios.PadronEnMemoria()


@pytest.fixture
def encolador():
    """Cloud Tasks de mentira: anota qué lotes se encolaron.

    Las pruebas encolan y después llaman a `procesar_lote` a mano, que es lo
    que hace la tarea de verdad. Así el reparto, el cierre y el reintento se
    prueban contra Postgres sin desplegar una cola.
    """
    from panel_api import diferida

    return diferida.EncoladorEnMemoria()


@pytest.fixture
def credenciales():
    """Firebase Auth de mentira. R6.1.a se prueba entera contra Postgres de
    verdad y este doble: las reglas que importan —quién entra, con qué
    límite, qué pasa tras una baja— son nuestras, no de Firebase."""
    from panel_api import credenciales as mod

    return mod.CredencialesEnMemoria()


@pytest.fixture
def actor():
    """Fabrica actores con un rol, para probar los permisos."""
    from panel_api.auth import Actor

    def _actor(rol="admin", uid=None, email=None, nombre=None):
        return Actor(
            uid=uid or f"uid-{rol}",
            email=email or f"{rol}@equipos.com.uy",
            rol=rol,
            nombre=nombre or rol.capitalize(),
        )

    return _actor


def ingesta_de(conn, encuesta_id):
    """D81 — la ruta de ingesta de una encuesta es la de su carga: la más
    reciente, o una nueva. Las rutas `/encuestas/<id>/sav/…` y
    `/encuestas/<id>/ingesta` ya no existen; toda ingesta es una carga."""
    from panel_api import encuestas

    return f"/cargas/{encuestas.carga_por_defecto(conn, encuesta_id)}/ingesta"
