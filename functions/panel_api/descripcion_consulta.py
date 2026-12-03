"""R-CON.1 (D102) — una definición de consulta, en palabras.

«Cómo se armó la audiencia» guardaba la definición de cada paso, pero la
pantalla mostraba solo el modo y la semilla: para saber *a quién* se había
buscado había que leer un JSON. Esto la cuenta como se diría:

    Departamento es alguno de: Montevideo, Canelones · Tramo etario es 18-24

Lo que la definición nombra por id —un atributo, una categoría, una
temática, un área, un cliente, una encuesta, un panel— se busca en la base
**al leer**. Si ya no existe, el criterio se muestra igual, como se guardó, y
se marca (`vigente = False`, con el motivo): el paso pasó y no se reescribe;
lo que cambia es que volver a correrlo no daría lo mismo. Nunca es un error.

Solo lee la bóveda y no llama a nadie.
"""

from . import atributos, db, demografia

OPERADOR_EN_PALABRAS = {
    "eq": "es", "ne": "no es", "in": "es alguno de:", "not_in": "no es ninguno de:",
    "lt": "es menor que", "lte": "es hasta", "gt": "es mayor que", "gte": "es desde",
    "contiene": "contiene",
}

ETIQUETA_DE_MODO = {
    "ranking": "por ranking", "aleatorio": "aleatorio (sorteo)",
    "segmento_completo": "segmento completo",
}


def _nombres(conn, tabla, ids):
    """`{id: nombre}` de los que existen. `tabla` es una constante de este
    módulo, nunca algo que llegó del cuerpo."""
    enteros = []
    for valor in ids:
        try:
            enteros.append(int(valor))
        except (TypeError, ValueError):
            continue
    if not enteros:
        return {}
    return {f["id"]: f["nombre"] for f in db.todas(
        conn, f"select id, nombre from {tabla} where id = any(%s)", (enteros,))}


def _lista(valor):
    if valor is None:
        return []
    return list(valor) if isinstance(valor, (list, tuple)) else [valor]


def _unir(textos):
    return ", ".join(str(t) for t in textos)


def _es_id(valor):
    return isinstance(valor, int) or (isinstance(valor, str) and valor.strip().isdigit())


def _atributo(criterio, catalogo):
    clave = criterio.get("dimension")
    atributo = catalogo.get(clave)
    operador = criterio.get("operador") or "eq"
    valores = _lista(criterio.get("valor"))
    if atributo is None:
        nombre = clave.replace("_", " ").capitalize() if clave else "Atributo"
        if clave == "edad":
            nombre = "Edad"
        else:
            return _descripcion(
                f"{nombre} {OPERADOR_EN_PALABRAS.get(operador, operador)} {_unir(valores)}",
                vigente=False, motivo=f"El atributo «{clave}» ya no existe en el catálogo.")
    else:
        nombre = atributo["etiqueta"]
    categorias = {c["clave"]: c["etiqueta"] for c in (atributo or {}).get("categorias") or []}
    faltan = []
    if categorias:
        textos = []
        for v in valores:
            if str(v) in categorias:
                textos.append(categorias[str(v)])
            else:
                textos.append(str(v))
                faltan.append(str(v))
    else:
        textos = [str(v) for v in valores]
    # Con un solo valor, «es alguno de» se lee «es».
    palabras = OPERADOR_EN_PALABRAS.get(operador, operador)
    if operador == "in" and len(textos) == 1:
        palabras = "es"
    if operador == "not_in" and len(textos) == 1:
        palabras = "no es"
    texto = f"{nombre} {palabras} {_unir(textos)}"
    if atributo is not None and not atributo.get("activo", True):
        return _descripcion(texto, vigente=False,
                            motivo=f"El atributo «{nombre}» está desactivado.")
    if faltan and operador not in ("lt", "lte", "gt", "gte", "contiene"):
        return _descripcion(texto, vigente=False, motivo=(
            f"{'La categoría' if len(faltan) == 1 else 'Las categorías'} "
            f"{_unir(faltan)} ya no {'existe' if len(faltan) == 1 else 'existen'} en «{nombre}»."))
    return _descripcion(texto)


def _tematica(conn, criterio):
    valores = _lista(criterio.get("valor"))
    ids = [v for v in valores if _es_id(v)]
    nombres_libres = [v for v in valores if not _es_id(v)]
    areas = _lista(criterio.get("areas"))
    tematicas = _nombres(conn, "tematica", ids)
    por_area = _nombres(conn, "area_tematica", areas)
    textos, faltan = [], []
    for v in ids:
        if int(v) in tematicas:
            textos.append(tematicas[int(v)])
        else:
            textos.append(f"temática {v}")
            faltan.append(f"temática {v}")
    textos += [str(n) for n in nombres_libres]
    for a in areas:
        if _es_id(a) and int(a) in por_area:
            textos.append(f"área {por_area[int(a)]}")
        else:
            textos.append(f"área {a}")
            faltan.append(f"área {a}")
    texto = f"Con información sobre {' o '.join(textos)}"
    if faltan:
        return _descripcion(texto, vigente=False, motivo=f"Ya no existe: {_unir(faltan)}.")
    return _descripcion(texto)


def _cliente(conn, criterio):
    valores = _lista(criterio.get("valor"))
    nombres = _nombres(conn, "cliente", [v for v in valores if _es_id(v)])
    textos, faltan = [], []
    for v in valores:
        if _es_id(v):
            if int(v) in nombres:
                textos.append(nombres[int(v)])
            else:
                textos.append(f"cliente {v}")
                faltan.append(f"cliente {v}")
        else:
            textos.append(str(v))
    que = " o ".join(textos)
    texto = (f"Participó en estudios para {que}" if criterio.get("operador") != "not_in"
             else f"No participó en estudios para {que}")
    if faltan:
        return _descripcion(texto, vigente=False, motivo=f"Ya no existe: {_unir(faltan)}.")
    return _descripcion(texto)


def _encuesta(conn, criterio):
    encuesta_id = criterio.get("valor")
    nombres = _nombres(conn, "encuesta", [encuesta_id])
    relacion = demografia.RELACIONES_ENCUESTA.get(criterio.get("relacion") or "audiencia",
                                                  "está en la audiencia de")
    try:
        nombre = nombres.get(int(encuesta_id))
    except (TypeError, ValueError):
        nombre = None
    que = f"«{nombre}»" if nombre else f"la encuesta {encuesta_id}"
    texto = (f"{relacion[0].upper()}{relacion[1:]} {que}" if criterio.get("operador") != "not_in"
             else f"No {relacion} {que}")
    if not nombre:
        return _descripcion(texto, vigente=False,
                            motivo=f"La encuesta {encuesta_id} ya no existe.")
    return _descripcion(texto)


def _descripcion(texto, vigente=True, motivo=None):
    salida = {"texto": texto, "vigente": vigente}
    if motivo:
        salida["motivo"] = motivo
    return salida


def describir_criterio(conn, criterio, catalogo=None):
    """Un criterio, en palabras, con `vigente` y, si no lo está, el motivo."""
    if not isinstance(criterio, dict):
        return _descripcion(str(criterio), vigente=False, motivo="Criterio mal formado.")
    if criterio.get("tipo") == "semantico":
        return _descripcion(f"Dijo algo sobre «{criterio.get('texto') or criterio.get('etiqueta')}»"
                            + (" (obligatorio)" if criterio.get("duro") else ""))
    dimension = criterio.get("dimension")
    if dimension in (demografia.DIMENSION_TEMATICA, demografia.DIMENSION_AREA_TEMATICA):
        if dimension == demografia.DIMENSION_AREA_TEMATICA:
            criterio = {**criterio, "valor": [], "areas": _lista(criterio.get("valor"))}
        return _tematica(conn, criterio)
    if dimension == demografia.DIMENSION_CLIENTE:
        return _cliente(conn, criterio)
    if dimension == demografia.DIMENSION_ENCUESTA:
        return _encuesta(conn, criterio)
    if dimension == demografia.DIMENSION_PARTICIPACION:
        # La etiqueta de la historia de participación ya está en palabras.
        return _descripcion(criterio.get("etiqueta") or "Historia de participación")
    if catalogo is None:
        catalogo = atributos.mapa_por_clave(conn, solo_activos=False)
    return _atributo(criterio, catalogo)


def describir(conn, definicion):
    """La definición entera: los criterios en palabras, el panel (si lo
    tiene) y si algo de lo que nombra ya no existe."""
    definicion = definicion or {}
    catalogo = atributos.mapa_por_clave(conn, solo_activos=False)
    criterios = [describir_criterio(conn, c, catalogo)
                 for c in definicion.get("criterios") or []]
    panel = None
    if definicion.get("panel_id"):
        nombres = _nombres(conn, "panel", [definicion["panel_id"]])
        try:
            nombre = nombres.get(int(definicion["panel_id"]))
        except (TypeError, ValueError):
            nombre = None
        panel = (_descripcion(f"Del panel «{nombre}»") if nombre else _descripcion(
            f"Del panel {definicion['panel_id']}", vigente=False,
            motivo=f"El panel {definicion['panel_id']} ya no existe."))
    return {
        "criterios": criterios,
        "panel": panel,
        "texto": " · ".join(c["texto"] for c in criterios) or "Sin criterios",
        "vigente": all(c["vigente"] for c in criterios) and (panel is None or panel["vigente"]),
    }
