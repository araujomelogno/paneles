# PEDIDO — Agregar audiencia se corta por tiempo y agota las conexiones

**Sistema:** Gestión de paneles · convocar y agregar audiencia (R-AU.2)
**Severidad:** Alta — con segmentos de unos cientos de personas la acción falla
(502), y los intentos cortados dejan la bóveda sin conexiones para toda la
aplicación
**Detectado:** 2026-12-02
**Entrega:** una sola versión

---

## 1. Qué pasó (medido)

- Al agregar audiencia desde una **consulta demográfica**, la pantalla devolvió
  **502** dos veces (18:35 y 18:37 UTC). El log de `api`: *«The request has been
  terminated because it has reached the maximum request timeout»*.
- Minutos después, la bóveda rechazó conexiones nuevas: *«remaining connection
  slots are reserved for roles with the SUPERUSER attribute»* (`db-f1-micro`,
  `max_connections = 25`).

## 2. La causa (verificada en el código)

`encuestas.convocar` —que también usa `agregar_audiencia_desde_consulta`—
inserta **una participación por persona, en un bucle**:

```python
for id_persona in habilitadas:
    nuevas += db.ejecutar(conn, "insert into participacion ... values (%s, %s, true) ...")
```

Cada inserción es un viaje a la base por el conector de VPC. Con unos cientos
de personas el pedido supera el tiempo límite. Al cortarlo Cloud Run, el
proceso puede seguir trabajando con su conexión abierta, y unos pocos
reintentos —más un envío de mensajes en lotes paralelos— agotan las 25
conexiones.

## 3. Qué se pide

### R-AUD.1 — Inserción en una sola sentencia (P0)

- [ ] Reemplazar el bucle por **una sola inserción** con todas las personas:

```sql
insert into participacion (encuesta_id, id_persona, convocado)
select %s, unnest(%s::uuid[]), true
on conflict (encuesta_id, id_persona) do update
      set convocado = true, convocado_en = now()
    where not participacion.convocado
```

- [ ] Revisar que la lista negra y el consentimiento (`lista_negra.activas_de`,
      `consentimiento.filtrar_con_consentimiento`) también resuelvan en **una
      consulta para todos**, no una por persona.
- [ ] Buscar el mismo patrón —una sentencia por persona dentro de un bucle— en
      los demás caminos masivos (envío de mensajes, registro de canales en
      bloque, borrados) y corregirlo donde exista.

### R-AUD.2 — Nada a medias (P0)

- [ ] Agregar audiencia corre en **una transacción**: o entran todas las
      personas y su registro en `encuesta_audiencia_agregado`, o ninguna.
- [ ] Un reintento del mismo paso (misma consulta, misma semilla) no duplica el
      registro del agregado.

### R-AUD.3 — En segundo plano si es grande (P1)

- [ ] Por encima de un umbral (por ejemplo, 2.000 personas), el agregado corre
      como trabajo diferido, con progreso visible, igual que las ingestas.

### R-AUD.4 — Cuidar las conexiones (P0)

- [ ] Toda conexión a la base tiene un **tiempo máximo de conexión** corto
      (`connect_timeout`, unos 10 s) y un **tiempo máximo por sentencia**
      (`statement_timeout`) menor que el tiempo límite de la función: así, si el
      pedido se corta, la base libera la conexión.
- [ ] La cola de Cloud Tasks de ingestas y envíos tiene un **tope de
      concurrencia** (`max_concurrent_dispatches`) que deje margen dentro de las
      25 conexiones de la bóveda.
- [ ] La pantalla muestra un error comprensible en lugar de un 502 genérico.

## 4. Definition of Done

- [ ] Agregar 1.000 personas desde una consulta demográfica termina en pocos
      segundos (test con 1.000 ids).
- [ ] Un fallo a mitad de la inserción no deja participaciones ni registro (test).
- [ ] Con la cola saturada, las conexiones abiertas a la bóveda no superan el
      tope configurado (verificable con `pg_stat_activity`).

## 5. Costos

**US$ 0.** Son cambios de código. Si aun así las 25 conexiones quedaran cortas,
la alternativa es pasar la bóveda a `db-g1-small` (unas 50 conexiones),
**alrededor de US$ 24 más por mes**: no hace falta si se aplican R-AUD.1 y
R-AUD.4.

## 6. Despliegue

Sigue las reglas del `CLAUDE.md` del repositorio. `VPC_CONNECTOR` se exporta
**en la terminal del despliegue** (no en el `.zshrc`: hay varios proyectos), y
después del `firebase deploy` se verifica que **todas** las funciones tengan el
conector.
