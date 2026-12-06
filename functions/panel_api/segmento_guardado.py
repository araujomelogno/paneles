"""D106 · R-LEN.3 — el segmento de una consulta se calcula una vez.

Ejecutar una consulta demográfica, pedir su composición y agregar su
audiencia recalculaban el segmento cada uno. Además de lento, era incoherente:
si entre la consulta y el agregar alguien se daba de baja o entraba una carga,
la audiencia agregada no era lo que se había visto.

Ahora la ejecución guarda su segmento —los `id_persona`, **en el orden del
sorteo**— en `consulta_segmento` (bóveda/0043), por `VIGENCIA_MINUTOS`. La
composición y agregar audiencia lo leen por el `ejecucion_id`.

* **Vigente**: se usa tal cual. Quien se dio de baja ya no está (la baja lo
  saca en cascada); el consentimiento y la lista negra los vuelve a mirar
  `encuestas.convocar` al agregar, como siempre.
* **Vencido**: se recalcula **una vez**, se vuelve a guardar en la misma
  ejecución y se avisa (`AVISO_RECALCULADO`): lo que se agrega puede no ser
  exactamente lo que se vio.
* **No coincide**: si la definición que llega no es la de la ejecución
  (otros criterios, otro panel, otra semilla), el segmento guardado no es el
  de esa consulta: se recalcula y se avisa. Nunca se usa el de otra.

Guardar no puede tumbar la consulta: si falla (la `0043` sin aplicar), queda
una línea en el log y los lectores recalculan.
"""

import json
import os

from . import db

VIGENCIA_MINUTOS = 120

VIGENTE = "vigente"
VENCIDO = "vencido"
NO_ENCONTRADO = "no_encontrado"
DISTINTO = "distinto"

AVISO_RECALCULADO = (
    "La consulta se ejecutó hace más de {vigencia}: su segmento ya no estaba "
    "guardado y se volvió a calcular. Si desde entonces alguien se dio de baja o "
    "entró una carga, puede no coincidir exactamente con lo que se vio.")
AVISO_SIN_SEGMENTO = (
    "No se encontró el segmento guardado de esta consulta: se volvió a calcular. "
    "Puede no coincidir exactamente con lo que se vio.")


def vigencia_minutos(entorno=None):
    entorno = os.environ if entorno is None else entorno
    try:
        return max(1, int(entorno.get("CONSULTA_SEGMENTO_VIGENCIA_MIN") or VIGENCIA_MINUTOS))
    except (TypeError, ValueError):
        return VIGENCIA_MINUTOS


def _texto_de_vigencia(minutos):
    if minutos % 60 == 0:
        horas = minutos // 60
        return f"{horas} hora{'s' if horas != 1 else ''}"
    return f"{minutos} minutos"


def aviso(estado, entorno=None):
    """El aviso de un segmento que no se pudo usar guardado, o None."""
    if estado == VENCIDO:
        return AVISO_RECALCULADO.format(vigencia=_texto_de_vigencia(vigencia_minutos(entorno)))
    if estado in (NO_ENCONTRADO, DISTINTO):
        return AVISO_SIN_SEGMENTO
    return None


def huella(definicion):
    """Lo que hace que dos definiciones den el mismo segmento: los criterios
    demográficos, el panel, la finalidad exigida y la semilla. La página, el
    límite y el orden de la tabla no lo cambian."""
    definicion = definicion or {}
    return json.dumps({
        "criterios": [c for c in definicion.get("criterios") or []
                      if (c or {}).get("tipo") == "demografico"],
        "panel_id": definicion.get("panel_id"),
        "finalidad": definicion.get("finalidad"),
        "semilla": definicion.get("semilla"),
    }, sort_keys=True, ensure_ascii=False, default=str)


def guardar(conn, ejecucion_id, ids, entorno=None):
    """Guarda el segmento de la ejecución (reemplaza el que tuviera) y borra
    los vencidos de cualquier ejecución. Una sentencia por paso, nunca una
    por persona. Devuelve si quedó guardado."""
    try:
        with conn.transaction():
            db.ejecutar(conn, """
                delete from consulta_segmento s
                 using consulta_ejecucion e
                 where e.id = s.ejecucion_id and e.segmento_vence_en < now()""")
            db.ejecutar(conn, "delete from consulta_segmento where ejecucion_id = %s",
                        (ejecucion_id,))
            db.ejecutar(conn, """
                insert into consulta_segmento (ejecucion_id, posicion, id_persona)
                select %s, t.n, t.id
                  from unnest(%s::uuid[]) with ordinality as t(id, n)""",
                        (ejecucion_id, [str(i) for i in ids]))
            filas = db.ejecutar(conn, """
                update consulta_ejecucion
                   set segmento_total = %s,
                       segmento_vence_en = now() + make_interval(mins => %s)
                 where id = %s""",
                                (len(ids), vigencia_minutos(entorno), ejecucion_id))
            if not filas:
                # Sin la fila de la ejecución no hay a qué colgarlo.
                raise LookupError("ejecución sin registrar")
        conn.commit()
        return True
    except Exception as error:  # noqa: BLE001
        conn.rollback()
        print(f"[segmento] no se pudo guardar el segmento: {type(error).__name__}")
        return False


def estado_de(conn, ejecucion_id, definicion=None):
    """`(estado, fila)` de la ejecución: si su segmento se puede usar para
    esta `definicion` (normalizada), y la fila de `consulta_ejecucion`."""
    if not ejecucion_id:
        return NO_ENCONTRADO, None
    try:
        fila = db.una(conn, """
            select id, definicion, segmento_total, segmento_vence_en,
                   segmento_vence_en > now() as vigente
              from consulta_ejecucion where id = %s::uuid""", (str(ejecucion_id),))
    except Exception:  # noqa: BLE001  — un id mal formado o la 0043 sin aplicar
        conn.rollback()
        return NO_ENCONTRADO, None
    if not fila or fila["segmento_total"] is None:
        return NO_ENCONTRADO, fila
    if definicion is not None and huella(fila["definicion"]) != huella(definicion):
        return DISTINTO, fila
    return (VIGENTE if fila["vigente"] else VENCIDO), fila


def ids(conn, ejecucion_id, desde=0, cantidad=None):
    """Los `id_persona` guardados, en el orden del sorteo; con `desde` y
    `cantidad`, una porción (la página que se ve)."""
    sql = """select id_persona from consulta_segmento
              where ejecucion_id = %s and posicion > %s"""
    parametros = [str(ejecucion_id), int(desde)]
    if cantidad is not None:
        sql += " and posicion <= %s"
        parametros.append(int(desde) + int(cantidad))
    sql += " order by posicion"
    return [str(f["id_persona"]) for f in db.todas(conn, sql, tuple(parametros))]


def universo(ejecucion_id, desde=0, cantidad=None):
    """El universo de composición (`desde`, `donde`, `params`) del segmento
    guardado, o de una porción. Un `join` por la clave primaria: no
    recalcula nada."""
    donde = "s.ejecucion_id = %s and s.posicion > %s"
    parametros = [str(ejecucion_id), int(desde)]
    if cantidad is not None:
        donde += " and s.posicion <= %s"
        parametros.append(int(desde) + int(cantidad))
    return ("from persona p join consulta_segmento s on s.id_persona = p.id_persona",
            donde, tuple(parametros))


def resolver(conn, ejecucion_id, definicion, calcular, entorno=None):
    """El segmento de la ejecución para `definicion` (normalizada):
    `(estado, aviso)`. Si no está vigente, `calcular()` devuelve los ids en
    el orden del sorteo y se guardan en la misma ejecución (si coincide), así
    el siguiente pedido ya no recalcula. Con `estado == VIGENTE` el segmento
    está en `consulta_segmento` y se lee con `ids` o `universo`; si no se
    pudo guardar, devuelve además los ids calculados."""
    estado, fila = estado_de(conn, ejecucion_id, definicion)
    if estado == VIGENTE:
        return VIGENTE, None, None
    calculados = calcular()
    if estado == VENCIDO and guardar(conn, ejecucion_id, calculados, entorno):
        return VIGENTE, aviso(VENCIDO, entorno), None
    # Sin `ejecucion_id` nadie dijo que hubiera uno guardado: no hay de qué
    # avisar (es el camino de siempre, para quien no lo manda).
    return estado, (aviso(estado, entorno) if ejecucion_id else None), calculados
