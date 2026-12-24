#!/usr/bin/env python3
"""Qué cargas embebieron la columna que identifica a la persona (D110).

Entre la carga mixta (D93) y la D110, una columna identificadora —el celular,
el correo, el documento— o la del ID de respuesta que viniera en la lista de
variables **sin marcarse** como demográfica se embebía: quedaba una respuesta
«Celular del panelista → …» en el store semántico, donde solo puede haber
`id_persona`.

    export DSN_BOVEDA="$(scripts/dsn_local.sh boveda)"
    export DSN_SEMANTICA="$(scripts/dsn_local.sh semantica)"
    python3 scripts/revisar_columna_identificadora.py

Busca los trabajos de ingesta con el problema en su plan congelado (bóveda) y
cuenta cuántas respuestas de esa columna **quedan** (semántico). Después de
limpiar con el reproceso se corre de nuevo: es la comprobación. El paso a paso
está en «DESPLIEGUE - columna identificadora fuera del store semántico».

**No escribe nada**: las dos conexiones van en una transacción `read only`.
Y nunca imprime un valor: solo nombres de columnas, de encuestas y de cargas,
y cantidades.

Sale con 0 si no queda nada, 1 si hay algo que limpiar y 2 si no se pudo
comprobar.
"""

import argparse
import os
import pathlib
import sys

RAIZ = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(RAIZ / "functions"))

import psycopg  # noqa: E402

from panel_api import db, ingesta  # noqa: E402

ID_DE_RESPUESTA = "ID de respuesta"

# El plan guarda lo que se eligió en `identificacion` (D93). El problema es
# que esa columna esté también en `preguntas` y no en `demograficas`: marcada,
# va a la bóveda y nunca se embebió. El `case` es porque el plan de un
# reproceso lleva `preguntas` como objeto y no como lista.
CONSULTA_TRABAJOS = """
select t.id as trabajo_id, t.estado, t.creado_en, t.destino_id as carga_id,
       ca.nombre as carga, e.id as encuesta_id, e.nombre as encuesta,
       e.ref_estudio::text as ref_estudio, c.columna, c.papel,
       t.plan->'identificacion'->>'tipo_identificador' as tipo
  from ingesta_trabajo t
 cross join lateral (values
         (t.plan->'identificacion'->>'columna_id', 'identificadora'),
         (t.plan->'identificacion'->>'columna_respuesta', 'respuesta')) c(columna, papel)
  left join carga ca    on t.destino_tipo = 'carga' and ca.id = t.destino_id
  left join encuesta e  on e.id = case when t.destino_tipo = 'encuesta'
                                       then t.destino_id else ca.encuesta_id end
 where c.columna is not null
   and exists (select 1
                 from jsonb_array_elements(
                        case jsonb_typeof(t.plan->'preguntas')
                             when 'array' then t.plan->'preguntas'
                             else '[]'::jsonb end) p
                where p->>'codigo' = c.columna)
   and not coalesce(t.plan->'demograficas' ? c.columna, false)
 order by e.id, c.columna, t.id
"""

# Lo vigente y lo que guarda el historial por carga (D95): lo segundo es lo
# que volvería al borrar una carga, así que también tiene que llegar a cero.
CONSULTA_LO_QUE_QUEDA = """
select (select count(*) from respuesta r where r.pregunta_id = p.id)::int as vigentes,
       (select count(*) from respuesta_carga h where h.pregunta_id = p.id)::int as historial
  from cuestionario c join pregunta p on p.cuestionario_id = c.id
 where c.ref_estudio = %s and p.codigo = %s
"""


def _que_es(papel, tipo):
    if papel == "respuesta":
        return ID_DE_RESPUESTA
    return ingesta.ETIQUETAS_DE_IDENTIFICADOR.get(tipo or ingesta.POR_ALIAS, tipo)


def buscar(boveda, semantica):
    """Una entrada por encuesta y columna, con sus cargas y lo que queda."""
    casos = {}
    for t in db.todas(boveda, CONSULTA_TRABAJOS):
        caso = casos.setdefault((t["encuesta_id"], t["columna"]), {
            "encuesta_id": t["encuesta_id"], "encuesta": t["encuesta"],
            "ref_estudio": t["ref_estudio"], "columna": t["columna"],
            "que_es": _que_es(t["papel"], t["tipo"]), "trabajos": [],
            "vigentes": 0, "historial": 0})
        caso["trabajos"].append(t)
    for caso in casos.values():
        if caso["ref_estudio"]:
            queda = db.una(semantica, CONSULTA_LO_QUE_QUEDA,
                           (caso["ref_estudio"], caso["columna"]))
            caso.update(queda or {})
    return list(casos.values())


def _imprimir(caso):
    if caso["encuesta_id"] is None:
        print(f"  columna {caso['columna']} ({caso['que_es']}) · trabajo(s) "
              + ", ".join(str(t["trabajo_id"]) for t in caso["trabajos"])
              + " · la carga o su encuesta ya se borró, y sus respuestas con ella")
        return
    print(f"  encuesta {caso['encuesta_id']} «{caso['encuesta']}» · columna "
          f"{caso['columna']} ({caso['que_es']})")
    print(f"      quedan {caso['vigentes']} respuestas y {caso['historial']} "
          f"filas de historial")
    for t in caso["trabajos"]:
        print(f"      carga {t['carga_id']} «{t['carga']}» · trabajo "
              f"{t['trabajo_id']} ({t['estado']}) · {t['creado_en']:%Y-%m-%d %H:%M}")


def informar(boveda, semantica):
    casos = buscar(boveda, semantica)
    pendientes = [c for c in casos if c["vigentes"] or c["historial"]]
    limpios = [c for c in casos if c not in pendientes]
    print(f"Columnas que identifican, con respuestas en el store semántico: "
          f"{len(pendientes)}")
    for caso in pendientes:
        _imprimir(caso)
    if limpios:
        print(f"Con el problema en el plan y nada escrito hoy: {len(limpios)}")
        for caso in limpios:
            _imprimir(caso)
    if pendientes:
        print("Este script no borra. Para cada una: ficha de la encuesta → "
              "«Corregir y reprocesar» → «Excluir la variable» en esa columna.")
        return 1
    print("No queda nada que limpiar.")
    return 0


def main():
    argparse.ArgumentParser(description=__doc__.splitlines()[0]).parse_args()
    faltan = [v for v in ("DSN_BOVEDA", "DSN_SEMANTICA") if not os.environ.get(v, "").strip()]
    if faltan:
        print(f"Falta {' y '.join(faltan)} en el entorno.")
        return 2
    try:
        with db.conectar(os.environ["DSN_BOVEDA"].strip(), "bóveda") as boveda, \
                db.conectar(os.environ["DSN_SEMANTICA"].strip(), "semántica") as semantica:
            # La garantía de que no escribe la da la base, no la buena voluntad.
            for conn in (boveda, semantica):
                conn.execute("set transaction read only")
            return informar(boveda, semantica)
    except psycopg.Error as error:
        print(f"No se pudo comprobar: {error}")
        return 2


if __name__ == "__main__":
    sys.exit(main())
