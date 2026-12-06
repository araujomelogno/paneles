"""D106 · R-LEN.1 — cuánto tarda cada etapa de un pedido, en el log.

Consultar, pedir la composición y agregar audiencia tardaban minutos y no
había cómo saber en qué. Cada uno de esos pedidos mide sus etapas con un
`Reloj` y deja **una** línea al terminar:

    [tiempos] consulta {"ms_total": 183.4, "etapas": [{"etapa": "segmento_y_sorteo", "ms": 52.1, "personas": 135}, …]}

Solo números y nombres de etapa: ni ids, ni criterios, ni nombres. Es lo
mismo que `diagnostico.etapas` de una consulta, que ya iba en la respuesta;
ahora además queda en el log, donde se lo puede buscar después del hecho.
"""

import contextlib
import json
import time

PREFIJO = "[tiempos]"


class Reloj:
    """Cronómetro de etapas. `marca(etapa, desde, **datos)` registra una etapa
    que empezó en `desde` (`time.perf_counter()`); `etapa(nombre, **datos)` lo
    hace como bloque `with`. Los `datos` son conteos, nunca contenido."""

    def __init__(self):
        self.arranque = time.perf_counter()
        self.etapas = []

    def marca(self, etapa, desde, **datos):
        self.etapas.append({
            "etapa": etapa,
            "ms": round((time.perf_counter() - desde) * 1000, 1),
            **datos,
        })

    @contextlib.contextmanager
    def etapa(self, nombre, **datos):
        desde = time.perf_counter()
        try:
            yield datos
        finally:
            self.marca(nombre, desde, **datos)

    @property
    def ms_total(self):
        return round((time.perf_counter() - self.arranque) * 1000, 1)

    def resumen(self, **datos):
        return {"ms_total": self.ms_total, **datos, "etapas": self.etapas}


def registrar(pedido, reloj, **datos):
    """Deja la línea del pedido en el log. Nunca levanta: medir no puede
    tumbar lo que mide."""
    try:
        print(f"{PREFIJO} {pedido} "
              f"{json.dumps(reloj.resumen(**datos), ensure_ascii=False, default=str)}")
    except Exception as error:  # noqa: BLE001
        print(f"{PREFIJO} {pedido} no se pudo registrar: {type(error).__name__}")
