"""D100 · R-AUD.4 — el presupuesto de conexiones de la bóveda.

La bóveda es un `db-f1-micro`: `max_connections = 25`, de las que Cloud SQL
reserva 3 para el superusuario. COLOQUIO, las migraciones y quien entra con
`psql` también las usan. El 02/12 se agotaron: pedidos cortados por tiempo que
seguían trabajando, sus reintentos y un envío de mensajes en paralelo.

Cada pedido o tarea en curso tiene **una** conexión a la bóveda. Las que
paneles puede tener abiertas a la vez salen de cuántos pedidos o tareas
pueden correr a la vez, y eso se fija al desplegar:

* `api`: `API_MAX_INSTANCIAS × API_CONCURRENCIA`;
* `whatsappwebhook`: `WEBHOOK_MAX_INSTANCIAS × 1`;
* las colas: `TAREAS_EN_PARALELO` (ingestas, envíos, catálogo de Alchemer y
  audiencias grandes, que van por la misma) y `CONSULTA_TAREAS_EN_PARALELO`.

La suma no puede pasar de `TOPE_PANELES` y una prueba lo comprueba
(`test_pedido_agregar_audiencia.py`). Subir un número sin bajar otro es pasar
la bóveda a `db-g1-small` (unas 50 conexiones, ~US$ 24 más por mes).

Estas variables se leen **al desplegar** (como `VPC_CONNECTOR`): se exportan en
la terminal del `firebase deploy`, no van en `functions/.env`.
"""

import os

MAX_CONNECTIONS_BOVEDA = 25
RESERVADAS_SUPERUSUARIO = 3
# Lo que queda para COLOQUIO, las migraciones y una consola abierta.
MARGEN_OTROS = 6
TOPE_PANELES = MAX_CONNECTIONS_BOVEDA - RESERVADAS_SUPERUSUARIO - MARGEN_OTROS  # 16


def _entero(nombre, defecto):
    try:
        return max(1, int(os.environ.get(nombre) or defecto))
    except ValueError:
        return defecto


def presupuesto():
    """Cuántas conexiones a la bóveda puede tener abiertas paneles, por
    función, con la configuración de este despliegue."""
    api_instancias = _entero("API_MAX_INSTANCIAS", 3)
    api_concurrencia = _entero("API_CONCURRENCIA", 3)
    webhook = _entero("WEBHOOK_MAX_INSTANCIAS", 2)
    ingesta = _entero("TAREAS_EN_PARALELO", 3)
    consulta = _entero("CONSULTA_TAREAS_EN_PARALELO", 2)
    por_funcion = {
        "api": api_instancias * api_concurrencia,
        "whatsappwebhook": webhook,
        "procesaringesta": ingesta,
        "procesarconsulta": consulta,
    }
    return {"api_max_instancias": api_instancias, "api_concurrencia": api_concurrencia,
            "webhook_max_instancias": webhook, "tareas_en_paralelo": ingesta,
            "consulta_tareas_en_paralelo": consulta, "por_funcion": por_funcion,
            "total": sum(por_funcion.values()), "tope": TOPE_PANELES}
