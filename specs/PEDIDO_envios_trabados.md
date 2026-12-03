# PEDIDO — Envíos de mensajes trabados y error en la vista previa

**Sistema:** Gestión de paneles · envío de mensajes (R-CF.5)
**Severidad:** Alta — un envío trabado bloquea el mensaje para siempre, y la
vista previa responde 500 en lugar de avisarlo
**Detectado:** 2026-12-02
**Se relaciona con:** `PEDIDO_agregar_audiencia_lento` (agotamiento de
conexiones, que fue lo que trabó el envío)
**Entrega:** una sola versión

---

## R-ENV.1 — La vista previa de un envío falla si hay uno en curso (P0)

**Qué pasa (log de producción, 2026-12-02 20:16 UTC).** Al abrir «Enviar» de un
mensaje que tiene un envío activo, la API responde **500** con:

```
mensajes.py, in _en_curso
    return {"trabajo_id": activo["id"]} if activo else None
KeyError: 'id'
```

`diferida.trabajo_activo` devuelve la columna con el alias **`trabajo_id`**
(`select id as trabajo_id, …`), y `mensajes._en_curso` lee `activo["id"]`.
Solo se dispara cuando **hay** un envío activo: es justo el caso en que la
pantalla debería decir «hay un envío en curso».

- [ ] Leer `activo["trabajo_id"]`.
- [ ] Buscar otros lectores de `trabajo_activo` con el mismo error.
- [ ] Test: vista previa de un mensaje con un trabajo activo devuelve 200 con
      `envio_en_curso`.

## R-ENV.2 — Un envío no puede quedar «activo» para siempre (P0)

El envío del mensaje 12 (trabajo 40, 390 destinatarios, 18:38 UTC) quedó activo
durante el agotamiento de conexiones: sus lotes no pudieron conectarse, Cloud
Tasks agotó los reintentos y el trabajo nunca se cerró. Con eso, el mensaje queda
bloqueado para siempre.

- [ ] Cuando un lote agota sus reintentos, el lote pasa a **fallido** y el
      trabajo se cierra como «terminado con errores», no queda «procesando».
- [ ] Un trabajo activo sin progreso por más de un plazo (por ejemplo, 30 min) se
      muestra como **trabado**, con dos acciones: **reanudar** los lotes que
      faltan o **cerrarlo**.
- [ ] Al reanudar un envío, los lotes que estaban «procesando» al trabarse se
      reprocesan **solo** para las personas sin registro en `envio`: lo que ya
      salió no se repite.

## Caso real, resuelto a mano

Trabajo 40: 5 lotes `ok`, 3 `pendiente`, ninguno a mitad. Se cerró por SQL
(lotes pendientes → `fallido`, trabajo → `terminada_con_errores`) y se reenvió
con «No enviado aún». Ese cierre no quedó auditado: es lo que R-ENV.2 tiene que
volver innecesario.

## Definition of Done

- [ ] La vista previa de un mensaje con un envío activo responde 200 con
      `envio_en_curso`, sin 500 (test).
- [ ] Un trabajo cuyos lotes agotan los reintentos queda cerrado como
      «terminado con errores», no activo (test).
- [ ] Un trabajo sin progreso por más del plazo se muestra como trabado, con
      «reanudar» y «cerrar» (test).
- [ ] Reanudar no le repite el mensaje a nadie con un registro en `envio` (test).
- [ ] Cerrar o reanudar queda auditado (quién, cuándo, qué trabajo).

## Costos

**US$ 0.** Arreglos de código. Lo único con costo son los mensajes de WhatsApp
que se reenvíen, a la tarifa de Meta; reanudar sin repetir evita pagar dos veces
el mismo mensaje.

## Despliegue

Sigue las reglas del `CLAUDE.md` del repositorio. `VPC_CONNECTOR` se exporta en
la terminal del despliegue, y después del `firebase deploy` se verifica que
todas las funciones tengan el conector.
