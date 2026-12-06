#!/usr/bin/env python3
"""D106 · PEDIDO_consultas_lentas — medir una consulta demográfica real, sin escribir.

El PEDIDO pide los tiempos con la definición de una encuesta real (la 46) y
el plan de la consulta del segmento. Este script toma la definición que esa
encuesta guardó al sumar audiencia (`encuesta_audiencia_agregado`), o una que
se le pase, y mide **las mismas funciones que usan las rutas**:

    # con el Auth Proxy abierto contra la bóveda (ver verificar_esquema.py)
    export DSN_BOVEDA="$(scripts/dsn_local.sh boveda)"

    python3 scripts/medir_consultas_lentas.py --encuesta 46
    python3 scripts/medir_consultas_lentas.py --encuesta 46 --explain
    python3 scripts/medir_consultas_lentas.py --definicion definicion.json --cruce sexo localidad
    python3 scripts/medir_consultas_lentas.py --encuesta 46 --ejecucion-id <uuid>

Qué mide, en este orden:

* **segmento** — `demografia.ids_ordenados`: el segmento entero, ordenado por
  el sorteo. Es lo que hace `POST /consultas` una sola vez (R-LEN.2).
* **página** — `demografia.datos_de` sobre las primeras `limite` personas.
* **composición** — `composicion.composicion_de_consulta` con la definición
  y un cruce. Sin `--ejecucion-id`, recalcula el segmento (el peor caso:
  lo que pasa cuando venció); con uno vigente, lee el guardado.
* **filtros de agregar** — lista negra y consentimiento sobre las primeras
  `--audiencia` personas del segmento (1.000 por defecto): lo que hace
  `encuestas.convocar` antes de insertar. El `insert` no se mide acá porque
  escribiría; su tiempo sale de la línea `[tiempos] audiencia` del log.

Con `--explain`, además, el `EXPLAIN (ANALYZE, BUFFERS)` de la consulta del
segmento: lo que hay que mirar es que `f_atributo_persona` aparezca con
`loops=1` (se lee una vez) y no con un `loops` del orden de las personas.

**No escribe nada**: todo corre en una transacción `read only` que se deshace
al final, así que se puede correr contra producción. Imprime números, nombres
de dimensiones y el plan; nunca nombres, correos ni ids de personas.

La medición de punta a punta —la request entera, con la red y la función— es
la del log: `[tiempos] consulta`, `[tiempos] composicion` y
`[tiempos] audiencia` (ver `docs/DESPLIEGUE - consultas lentas.md`).
"""

import argparse
import json
import os
import pathlib
import sys
import time

RAIZ = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(RAIZ / "functions"))

from panel_api import (  # noqa: E402
    composicion,
    consentimiento,
    consultas,
    db,
    demografia,
    lista_negra,
)

FINALIDAD = consentimiento.CONTACTO
OBJETIVOS_S = {"consulta": 2.0, "composicion": 3.0, "agregar": 5.0}


def _conectar():
    import psycopg
    from psycopg.rows import dict_row

    dsn = os.environ.get("DSN_BOVEDA")
    if not dsn:
        sys.exit("Falta DSN_BOVEDA en el entorno (ver el encabezado de este script).")
    conn = psycopg.connect(dsn, row_factory=dict_row, autocommit=False)
    # La garantía de que no escribe la da la base, no la buena voluntad.
    conn.execute("set transaction read only")
    return conn


def definicion_de_encuesta(conn, encuesta_id):
    """La última definición con la que esa encuesta sumó audiencia."""
    fila = db.una(conn, """
        select definicion, semilla, modo, via, creado_en
          from encuesta_audiencia_agregado
         where encuesta_id = %s and definicion is not null
         order by id desc limit 1""", (encuesta_id,))
    if not fila:
        sys.exit(f"La encuesta {encuesta_id} no tiene una audiencia agregada desde una "
                 "consulta: pasá la definición con --definicion.")
    definicion = dict(fila["definicion"] or {})
    definicion.setdefault("semilla", fila["semilla"])
    return definicion, fila


def _medir(etiqueta, funcion, filas):
    desde = time.perf_counter()
    resultado = funcion()
    segundos = time.perf_counter() - desde
    filas.append((etiqueta, segundos))
    return resultado, segundos


def explicar(conn, criterios, panel_id, semilla):
    sql, parametros = demografia._sql_segmento(
        criterios, panel_id, FINALIDAD, solo_ids=True,
        catalogo_por_clave=demografia.catalogo(conn))
    if semilla:
        sql += f" order by {demografia.ORDEN_DE_SORTEO}"
        parametros.append(semilla)
    with conn.cursor() as cur:
        cur.execute("explain (analyze, buffers) " + sql, tuple(parametros))
        return [next(iter(f.values())) for f in cur.fetchall()]


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    origen = parser.add_mutually_exclusive_group(required=True)
    origen.add_argument("--encuesta", type=int,
                        help="toma la definición de su última audiencia agregada")
    origen.add_argument("--definicion", help="JSON con la definición de la consulta")
    parser.add_argument("--cruce", nargs=2, default=["sexo", "localidad"],
                        metavar=("A", "B"))
    parser.add_argument("--audiencia", type=int, default=1000,
                        help="cuántas personas pasar por los filtros de agregar")
    parser.add_argument("--ejecucion-id",
                        help="mide además la composición con su segmento guardado")
    parser.add_argument("--explain", action="store_true")
    parser.add_argument("--json", action="store_true", help="salida en una línea JSON")
    args = parser.parse_args()

    conn = _conectar()
    try:
        if args.encuesta:
            definicion, fila = definicion_de_encuesta(conn, args.encuesta)
            procedencia = (f"encuesta {args.encuesta} · {fila['via']} · {fila['modo']} · "
                           f"{fila['creado_en']:%Y-%m-%d %H:%M}")
        else:
            definicion = json.loads(pathlib.Path(args.definicion).read_text())
            procedencia = args.definicion
        definicion = {**definicion, "semilla": definicion.get("semilla") or "medicion"}
        normalizada = consultas.normalizar_definicion(definicion, conn)
        if any(c["tipo"] == "semantico" for c in normalizada["criterios"]):
            sys.exit("La definición tiene criterios semánticos: este script mide la "
                     "consulta demográfica (la semántica deja su `[tiempos] consulta`).")
        criterios = [c for c in normalizada["criterios"] if c["tipo"] == "demografico"]
        panel_id, semilla = normalizada["panel_id"], normalizada["semilla"]
        limite = normalizada["limite"]

        filas = []
        ids, t_segmento = _medir(
            "segmento (una vez, en el orden del sorteo)",
            lambda: demografia.ids_ordenados(conn, criterios, panel_id, FINALIDAD,
                                             semilla=semilla), filas)
        _, t_pagina = _medir(f"página ({min(limite, len(ids))} personas)",
                             lambda: demografia.datos_de(conn, ids[:limite]), filas)
        con_finalidad = {**definicion, "finalidad": FINALIDAD}
        _, t_composicion = _medir(
            "composición, segmento recalculado (peor caso)",
            lambda: composicion.composicion_de_consulta(
                conn, definicion=con_finalidad, cruce_de=args.cruce), filas)
        t_guardado = None
        if args.ejecucion_id:
            salida, t_guardado = _medir(
                "composición, segmento guardado",
                lambda: composicion.composicion_de_consulta(
                    conn, definicion=con_finalidad, cruce_de=args.cruce,
                    ejecucion_id=args.ejecucion_id), filas)
            if salida.get("segmento_origen") != "guardado":
                filas[-1] = (filas[-1][0] + f" — NO: {salida.get('segmento_origen')}",
                             filas[-1][1])
        muestra = ids[:args.audiencia]
        _, t_negra = _medir(f"agregar · lista negra ({len(muestra)})",
                            lambda: lista_negra.activas_de(conn, muestra), filas)
        _, t_consent = _medir(f"agregar · consentimiento ({len(muestra)})",
                              lambda: consentimiento.filtrar_con_consentimiento(
                                  conn, muestra, FINALIDAD), filas)
        plan = explicar(conn, criterios, panel_id, semilla) if args.explain else None
    finally:
        conn.rollback()
        conn.close()

    consulta = t_segmento + t_pagina
    composicion_s = t_guardado if t_guardado is not None else t_composicion
    resumen = {
        "procedencia": procedencia,
        "criterios": [c.get("dimension") for c in criterios],
        "personas": len(ids),
        "consulta_s": round(consulta, 3),
        "composicion_s": round(composicion_s, 3),
        "composicion_recalculada_s": round(t_composicion, 3),
        "agregar_filtros_s": round(t_negra + t_consent, 3),
    }
    if args.json:
        print(json.dumps({**resumen, "plan": plan}, ensure_ascii=False))
        return 0

    print(f"Definición: {procedencia}")
    print(f"Criterios: {', '.join(resumen['criterios']) or '(ninguno)'} · "
          f"segmento: {len(ids)} personas\n")
    for etiqueta, segundos in filas:
        print(f"  {etiqueta:52s} {segundos:7.3f} s")
    print()
    for nombre, valor, objetivo in [
        ("consulta (segmento + página)", consulta, OBJETIVOS_S["consulta"]),
        ("composición", composicion_s, OBJETIVOS_S["composicion"]),
        ("agregar (filtros; el insert, en el log)", t_negra + t_consent, OBJETIVOS_S["agregar"]),
    ]:
        marca = "ok" if valor < objetivo else "POR ENCIMA"
        print(f"  {nombre:52s} {valor:7.3f} s  (objetivo < {objetivo:g} s: {marca})")
    if plan:
        print("\nEXPLAIN (ANALYZE, BUFFERS) de la consulta del segmento:\n")
        print("\n".join(plan))
        if any("f_atributo_persona" in linea and "loops=1)" not in linea
               for linea in plan if "Function Scan" in linea):
            print("\n→ f_atributo_persona se recorre más de una vez: revisar el plan.")
    return 0 if (consulta < OBJETIVOS_S["consulta"]
                 and composicion_s < OBJETIVOS_S["composicion"]) else 1


if __name__ == "__main__":
    sys.exit(main())
