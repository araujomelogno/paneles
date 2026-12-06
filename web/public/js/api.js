/* Cliente de la API.

   En producción pega contra las Cloud Functions, mandando el ID token de
   Firebase Auth en el header Authorization; el backend resuelve el rol
   contra el padrón de usuarios.

   Si el proyecto todavía no está configurado, `estado.demo` queda en true
   y las llamadas se resuelven contra el backend en memoria de `demo.js`.
   Es para recorrer la interfaz: no guarda nada y no toca ninguna base. */

import * as demo from './demo.js';

const BASE = (window.API_BASE || '/api').replace(/\/$/, '');

export const estado = {
  demo: false,
  obtenerToken: async () => null,
};

export class ErrorApi extends Error {
  constructor(mensaje, status, cuerpo) {
    super(mensaje);
    this.status = status;
    this.cuerpo = cuerpo || {};
    this.codigo = this.cuerpo.error || 'error';
    this.detalle = this.cuerpo.detalle;
  }
}

/* D99 · R-ALB.3 — un pedido con tiempo máximo nunca deja la pantalla
   girando: vencido, es un `ErrorApi` con `codigo = 'tiempo'` y el mensaje
   que la pantalla muestra con sus opciones. El servidor no se entera (su
   propia espera, la de Alchemer, es más corta), y si contesta tarde la
   respuesta se descarta. */
export const MENSAJE_TIEMPO = 'Alchemer tardó demasiado en responder.';

/* D100 · R-AUD.4 — cuando lo que vuelve no es del servidor sino de lo que
   está adelante (Hosting corta a los 60 s con un 502/504 sin cuerpo), la
   pantalla dice qué pasó en lugar de «Error 502». Lo que estaba haciendo pudo
   haber terminado igual: por eso se pide revisar antes de repetir. */
export function mensajeSinCuerpo(status) {
  if ([502, 503, 504].includes(status)) {
    return 'El servidor tardó demasiado en responder o está ocupado. La operación pudo '
      + 'no completarse: revisá el resultado antes de repetirla.';
  }
  return `Error ${status}`;
}

function conTiempo(promesa, ms, mensaje = MENSAJE_TIEMPO, motivo = 'alchemer_tiempo',
  alVencer = null) {
  if (!ms) return promesa;
  let reloj;
  const vencido = new Promise((_, rechazar) => {
    reloj = setTimeout(() => {
      if (alVencer) alVencer();
      rechazar(new ErrorApi(mensaje, 0, { error: 'tiempo', mensaje, detalle: { motivo } }));
    }, ms);
  });
  return Promise.race([promesa, vencido]).finally(() => clearTimeout(reloj));
}

/* D106 · R-LEN.4 — `signal` cancela el pedido (un `AbortController` de la
   pantalla: el pedido anterior se abandona cuando sale otro). `tiempo` corta
   la espera propia antes que Hosting, con `mensajeTiempo` como motivo; al
   vencer también cancela el `fetch`, para no dejar la conexión abierta. */
function pedir(metodo, camino, { cuerpo, consulta, tiempo, mensajeTiempo, signal } = {}) {
  if (!mensajeTiempo) {
    return conTiempo(pedirSinTiempo(metodo, camino, { cuerpo, consulta, signal }), tiempo);
  }
  const propio = new AbortController();
  if (signal) {
    if (signal.aborted) propio.abort();
    else signal.addEventListener('abort', () => propio.abort(), { once: true });
  }
  return conTiempo(pedirSinTiempo(metodo, camino, { cuerpo, consulta, signal: propio.signal }),
    tiempo, mensajeTiempo, 'tiempo_de_la_pantalla', () => propio.abort());
}

async function pedirSinTiempo(metodo, camino, { cuerpo, consulta, signal } = {}) {
  if (estado.demo) {
    const respuesta = await demo.responder(metodo, camino, cuerpo, consulta);
    // En la demo no hay red que cortar: lo cancelado se descarta igual.
    if (signal?.aborted) throw new DOMException('Pedido cancelado', 'AbortError');
    return respuesta;
  }

  const url = new URL(BASE + camino, window.location.origin);
  Object.entries(consulta || {}).forEach(([clave, valor]) => {
    if (valor !== undefined && valor !== null && valor !== '') {
      url.searchParams.set(clave, valor);
    }
  });

  const token = await estado.obtenerToken();
  const respuesta = await fetch(url, {
    method: metodo,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    signal,
  });

  let datos = {};
  try { datos = await respuesta.json(); } catch { /* respuesta sin cuerpo */ }

  if (!respuesta.ok) {
    throw new ErrorApi(datos.mensaje || mensajeSinCuerpo(respuesta.status),
      respuesta.status, datos);
  }
  return datos;
}

/* Subida con avance.

   `fetch` no informa el progreso de la subida: no hay forma estándar de
   escuchar cuántos bytes salieron. Para los cuerpos grandes —el `.sav` viaja
   en base64 adentro del JSON y puede pesar varios MB— eso deja la pantalla
   sin nada que mostrar justo cuando la espera se hace larga, así que esos
   pedidos van por XHR, que sí lo informa. */
export async function subir(camino, cuerpo, { alSubir } = {}) {
  if (estado.demo) {
    alSubir?.(1);
    return demo.responder('POST', camino, cuerpo, {});
  }

  const token = await estado.obtenerToken();
  const url = new URL(BASE + camino, window.location.origin);
  const carga = JSON.stringify(cuerpo);

  return new Promise((resolver, rechazar) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Content-Type', 'application/json');
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    xhr.upload.onprogress = (evento) => {
      if (evento.lengthComputable) alSubir?.(evento.loaded / evento.total);
    };
    xhr.upload.onload = () => alSubir?.(1);

    xhr.onload = () => {
      let datos = {};
      try { datos = JSON.parse(xhr.responseText); } catch { /* sin cuerpo */ }
      if (xhr.status >= 200 && xhr.status < 300) { resolver(datos); return; }
      rechazar(new ErrorApi(
        datos.mensaje || mensajeSinCuerpo(xhr.status), xhr.status, datos));
    };
    // Sin respuesta del servidor no hay status ni cuerpo: el caso típico es
    // que el cuerpo haya superado el límite de request y lo corte el hosting
    // antes de llegar a la función.
    xhr.onerror = () => rechazar(new ErrorApi(
      'No se pudo completar la subida. Revisá la conexión; si el archivo es '
      + 'grande, puede estar excediendo el tamaño máximo que admite el envío.',
      0, { error: 'red' }));
    xhr.onabort = () => rechazar(new ErrorApi('Subida cancelada.', 0, {}));

    xhr.send(carga);
  });
}

const GET = (camino, consulta, opciones) => pedir('GET', camino, { consulta, ...opciones });
const POST = (camino, cuerpo, opciones) => pedir('POST', camino, { cuerpo, ...opciones });
const PUT = (camino, cuerpo) => pedir('PUT', camino, { cuerpo });
const PATCH = (camino, cuerpo) => pedir('PATCH', camino, { cuerpo });
const DELETE = (camino, consulta) => pedir('DELETE', camino, { consulta });

/* ── Fase 1 (superficie del HANDOFF) ────────────────────────────── */

export const yo = () => GET('/yo');

export const panelistas = {
  listar: (consulta) => GET('/panelistas', consulta),
  ficha: (idPersona) => GET(`/panelistas/${idPersona}`),
  alta: (cuerpo) => POST('/panelistas', cuerpo),
  editar: (idPersona, cambios) => PATCH(`/panelistas/${idPersona}`, cambios),
  agregarAlias: (idPersona, origen, idEnOrigen) =>
    POST(`/panelistas/${idPersona}/alias`, { origen, id_en_origen: idEnOrigen }),
  quitarAlias: (idPersona, origen, idEnOrigen) =>
    DELETE(`/panelistas/${idPersona}/alias/${encodeURIComponent(origen)}/${encodeURIComponent(idEnOrigen)}`),
  // R6.1.a — dispara el envío del enlace para que la persona cree su
  // contraseña del portal. No devuelve ninguna credencial: quien lo pide no
  // ve ni define nada, solo hace que salga el correo.
  emitirAccesoAlPortal: (idPersona) => POST(`/panelistas/${idPersona}/acceso-portal`, {}),
  accesosAlPortal: (idPersona) => GET(`/panelistas/${idPersona}/acceso-portal`),

  /* Fase 7 — la ficha **seudónima**, la que se abre desde un resultado.

     Es otra cosa que `ficha()`: esa trae nombre y contacto y es, por
     definición, una reidentificación. Esta trae atributos y nada
     identificatorio, y por eso se puede abrir con un clic. */
  fichaSeudonima: (idPersona, consulta) =>
    GET(`/panelistas/${idPersona}/ficha`, consulta),
  /* R7.6 — qué respondió, de qué estudio. Queda registrado del lado del
     servidor: no hay forma de pedirlo «sin que cuente». */
  respuestas: (idPersona, consulta) =>
    GET(`/panelistas/${idPersona}/respuestas`, consulta),
  estudiosConRespuestas: (idPersona) =>
    GET(`/panelistas/${idPersona}/respuestas/estudios`),
};

/* R7.5 — los números de los dos stores. */
export const estadisticas = {
  todo: () => GET('/estadisticas'),
  sinRespuestas: (limite) => GET('/estadisticas/sin-respuestas',
                                 limite ? { limite } : {}),
};

/* R7.4 — las columnas de la lista de resultados y su memoria. */
export const preferenciasDeUsuario = {
  ver: () => GET('/mi/preferencias'),
  guardar: (columnas) => PUT('/mi/preferencias',
                             { columnas_resultado: columnas }),
};

/* R-ASYNC.3 — el avance de una carga en diferido.

   Confirmar una ingesta ya no devuelve el resultado: devuelve un trabajo, y
   el resultado se consulta acá. El estado vive en la base, así que sobrevive
   a cerrar la pestaña. */
export const ingestas = {
  listar: (consulta) => GET('/ingestas', consulta),
  ver: (trabajoId, { lotes = false } = {}) =>
    GET(`/ingestas/${trabajoId}`, lotes ? { lotes: '1' } : {}),
  reintentar: (trabajoId, indice) =>
    POST(`/ingestas/${trabajoId}/reintentar`,
         indice === undefined || indice === null ? {} : { indice }),
  /* D92 · R-CAN-C.4 — detener una ingesta en curso (los lotes pendientes
     quedan cancelados) y reanudarla (vuelve a encolar los cancelados). */
  detener: (trabajoId) => POST(`/ingestas/${trabajoId}/detener`, {}),
  reanudar: (trabajoId) => POST(`/ingestas/${trabajoId}/reanudar`, {}),
  /* D101 · R-ENV.2 — un trabajo sin progreso: reanudar lo que falta o
     cerrarlo. Queda registrado quién y cuándo. */
  reanudarTrabado: (trabajoId) => POST(`/ingestas/${trabajoId}/trabado/reanudar`, {}),
  cerrarTrabado: (trabajoId) => POST(`/ingestas/${trabajoId}/trabado/cerrar`, {}),
};

export const revisiones = {
  listar: (estadoRevision = 'pendiente') => GET('/revisiones', { estado: estadoRevision }),
  resolver: (id, decision, idPersona) =>
    POST(`/revisiones/${id}/resolver`, { decision, id_persona: idPersona }),
};

export const paneles = {
  /* R-EU.8 — los archivados no vienen salvo que se pidan. */
  listar: (incluirArchivados = false) =>
    GET('/paneles', incluirArchivados ? { incluir_archivados: '1' } : {}),
  ver: (id) => GET(`/paneles/${id}`),
  crear: (nombre, descripcion) => POST('/paneles', { nombre, descripcion }),
  cambiarEstado: (id, estadoPanel) => PATCH(`/paneles/${id}`, { estado: estadoPanel }),
  miembros: (id, estadoMembresia = 'activo') =>
    GET(`/paneles/${id}/miembros`, { estado: estadoMembresia }),
  agregarMiembros: (id, idsPersona) => POST(`/paneles/${id}/miembros`, { ids_persona: idsPersona }),
  quitarMiembro: (id, idPersona) => DELETE(`/paneles/${id}/miembros/${idPersona}`),
};

export const consentimientos = {
  otorgar: (idPersona, finalidad, versionTexto) =>
    POST(`/consentimientos/${idPersona}`, { finalidad, version_texto: versionTexto }),
  retirar: (idPersona, finalidad) =>
    POST(`/consentimientos/${idPersona}/retiro`, { finalidad }),
};

export const cumplimiento = {
  pendientes: () => GET('/cumplimiento/pendientes'),
  reintentar: () => POST('/cumplimiento/reintentar', {}),
  /* R5.3 — las bajas que algún sistema consumidor todavía no confirmó haber
     ejecutado. Es distinto de `pendientes`: eso mira el store semántico de
     `paneles`, esto mira a todos los sistemas registrados. */
  borrados: () => GET('/cumplimiento/borrados'),
  /* D92 · R-CAN-C.3 — las limpiezas de cargas provisorias abandonadas
     (cuántas y cuándo) y dispararla a mano. */
  provisorias: () => GET('/cumplimiento/provisorias'),
  limpiarProvisorias: () => POST('/cumplimiento/provisorias/limpieza', {}),
  auditoriaPii: () => GET('/auditoria/pii'),
  /* Qué migraciones están aplicadas en cada base. Devuelve 500 cuando falta
     alguna, con el detalle en el cuerpo: la página lo lee de ahí. */
  esquema: () => GET('/diagnostico/esquema'),
  // R4.3/R4.5 — si la landing está endurecida y si el canal de WhatsApp está
  // listo. Va acá porque su ausencia es una condición para no anunciar la
  // landing, no un detalle técnico.
  contacto: () => GET('/diagnostico/contacto'),
  // R-MAIL.4 — un correo de prueba a una dirección, sin crear un panelista,
  // y el registro de envíos (por defecto, los fallidos).
  correoPrueba: (destino) => POST('/diagnostico/contacto/correo-prueba', { destino }),
  envios: (estado = 'fallido') => GET('/diagnostico/contacto/envios', { estado }),
};

export const encuestas = {
  /* R-ENC.2 (D90) — además del panel y el tipo, por estado y por cliente. */
  listar: (panelId, tipo, { estado, clienteId } = {}) => GET('/encuestas', {
    ...(panelId ? { panel_id: panelId } : {}), ...(tipo ? { tipo } : {}),
    ...(estado ? { estado } : {}), ...(clienteId ? { cliente_id: clienteId } : {}) }),
  ver: (id) => GET(`/encuestas/${id}`),
  /* R-EU.2 — los datos del estudio viven en la encuesta. R-AU.3 — de panel
     (`panel_id`) o independiente (`tipo: 'independiente'`), con los datos del
     formulario común (`estudio.js`) y las temáticas puestas a mano. */
  crear: (datos) => POST('/encuestas', datos),
  cambiarEstado: (id, estadoEncuesta) => PATCH(`/encuestas/${id}`, { estado: estadoEncuesta }),
  editar: (id, cambios) => PATCH(`/encuestas/${id}`, cambios),
  /* R-EU.1 — ingestar en una encuesta es abrir una carga y seguir el flujo
     de la carga (`cargas.analizar`, `cargas.ingestar`). */
  nuevaCarga: (id, datos) => POST(`/encuestas/${id}/cargas`, datos),
  /* R-ALC (D97) — vincular la encuesta con una de Alchemer (o
     «Actualizar desde Alchemer», sin id) y proponer temáticas con él. */
  vincularAlchemer: (id, alchemerId) =>
    POST(`/encuestas/${id}/alchemer`, alchemerId ? { alchemer_id: alchemerId } : {}),
  tematicasDesdeAlchemer: (id) => POST(`/encuestas/${id}/alchemer/tematicas`, {}),
  /* R-ALB.5 (D99) — cambiar el enlace de Alchemer de una encuesta ya
     vinculada. La revisión (`solo_revisar`) sale de la misma ruta. */
  cambiarEnlaceAlchemer: (id, enlaceId, soloRevisar = false) =>
    POST(`/encuestas/${id}/alchemer/enlace`,
      { enlace_id: enlaceId, ...(soloRevisar ? { solo_revisar: true } : {}) },
      { tiempo: alchemer.tiempoMs }),
  /* R-WA.6 (D98) — cuántas respuestas de WhatsApp tiene (y cuántas nuevas
     desde la última carga), y su `.sav` con el diccionario del Flow. */
  whatsapp: (id) => GET(`/encuestas/${id}/whatsapp/resumen`),
  whatsappArchivo: (id) => POST(`/encuestas/${id}/whatsapp/archivo`, {}),
  guardarTematicas: (id, tematicas) => PUT(`/encuestas/${id}/tematicas`, { tematicas }),
  /* R-EU.5 — «crear encuesta con estos panelistas»: la foto de la selección
     vigente. R-ALE.3 — o de todo el segmento (`segmento_completo`). */
  desdeConsulta: (nombre, resultado, definicion, datos = {}) =>
    POST('/encuestas/desde-consulta', { nombre, resultado, definicion, ...datos }),
  /* R-AU.2 — sumar a la audiencia desde el resultado de una consulta: una
     `cantidad` sorteada o `segmento_completo`. Y cómo se armó, paso a paso. */
  agregarAudiencia: (id, cuerpo) => POST(`/encuestas/${id}/audiencia`, cuerpo),
  /* D100 · R-AUD.3 — un agregado grande corre en segundo plano: su estado. */
  trabajoDeAudiencia: (id, trabajoId) => GET(`/encuestas/${id}/audiencia/trabajos/${trabajoId}`),
  pasosDeAudiencia: (id) => GET(`/encuestas/${id}/audiencia`),
  /* R-EU.9 — borrar un estudio. La vista previa sale de la misma ruta. */
  previaDeBorrado: (id) => POST(`/encuestas/${id}/borrado`, { solo_revisar: true }),
  borrar: (id, confirmacion) => POST(`/encuestas/${id}/borrado`, { confirmacion }),
  convocar: (id, { idsPersona, todoElPanel } = {}) =>
    POST(`/encuestas/${id}/convocatoria`, {
      ids_persona: idsPersona, todo_el_panel: !!todoElPanel,
    }),
  /* R-ENC.1 — de a 50, paginada en el servidor: `pagina`, `buscar`,
     `respondio`, `convocado`, `mensaje_id`, `recibio` y (R-SEG.1)
     `estado_mensaje` (varios separados por coma: no_enviado, enviado,
     entregado, leido, fallido; cuenta el último envío). */
  participacion: (id, consulta = {}) => GET(`/encuestas/${id}/participacion`, consulta),
  /* R-CF.1 — quién cambió el estado, cuándo, de qué a qué. */
  historialDeEstado: (id) => GET(`/encuestas/${id}/estados`),
  /* R-CF.2 — sumar panelistas a mano: una línea por persona (id_persona,
     correo o celular). Pasa por la convocatoria de siempre. */
  agregarPanelistas: (id, lineas) => POST(`/encuestas/${id}/panelistas`, { lineas }),
  cruce: (id) => GET(`/encuestas/${id}/cruce`),
  // R3.12.a — la muestra para precargar en la plataforma de campo.
  muestra: (id, conContacto = false) =>
    GET(`/encuestas/${id}/muestra`, conContacto ? { con_contacto: '1' } : {}),
};

/* ── Fase 2 ─────────────────────────────────────────────────────── */

/* El cuerpo de una consulta es la «definición»: criterios, modo y
   parámetros. Se manda igual para correrla y para guardarla, así que una
   consulta guardada se vuelve a correr sin traducir nada. */
export const consultas = {
  correr: (definicion) => POST('/consultas', definicion),
  csv: (definicion) => POST('/consultas', { ...definicion, formato: 'csv' }),
  guardadas: (panelId) => GET('/consultas/guardadas', panelId ? { panel_id: panelId } : {}),
  guardar: (nombre, definicion, descripcion) =>
    POST('/consultas/guardadas', { nombre, definicion, descripcion }),
  verGuardada: (id) => GET(`/consultas/guardadas/${id}`),
  borrarGuardada: (id) => DELETE(`/consultas/guardadas/${id}`),
  /* R-VER.10 — el intercambio con Claude de una ejecución: lo que se mandó
     y lo que volvió, por lote. Solo admin, y solo si el modo de depuración
     estaba encendido cuando corrió. */
  capturas: (ejecucionId) => GET(`/consultas/capturas/${ejecucionId}`),
  /* R-CS · A2 — lo que costaría, sin correr nada. La misma ruta que
     ejecuta, con la bandera: el número que se muestra antes de gastar sale
     del mismo plan que después se lanza. */
  estimar: (definicion) => POST('/consultas', { ...definicion, solo_estimar: true }),
  /* R-CS · cambio 5 — la completa no responde con el ranking: encola y
     devuelve el estado de la ejecución (202). */
  lanzarCompleta: (definicion, presupuestoUsd) => POST('/consultas', {
    ...definicion, alcance: 'completo', presupuesto_usd: presupuestoUsd,
    confirmar_costo: true,
  }),
  ejecuciones: () => GET('/consultas/ejecuciones'),
  ejecucion: (id, consulta = {}) => GET(`/consultas/ejecuciones/${id}`, consulta),
  reintentarEjecucion: (id, presupuestoUsd) =>
    POST(`/consultas/ejecuciones/${id}/reintentar`,
      presupuestoUsd ? { presupuesto_usd: presupuestoUsd } : {}),
  cancelarEjecucion: (id) => POST(`/consultas/ejecuciones/${id}/cancelar`, {}),
  /* R-CON.3 — la composición del resultado, resuelta en la bóveda: con la
     `definicion` (demográfica, con su semilla) compara segmento y muestra;
     con `ids_persona` (semántica) es la composición de esa gente.
     D106 — con `ejecucionId` usa el segmento que guardó la ejecución, sin
     recalcularlo; `signal` la cancela y a los `tiempoComposicionMs` la
     pantalla corta su espera, antes que los 60 s de Hosting. */
  composicion: ({ definicion, idsPersona, ejecucionId, dimensiones, cruce, umbralPp,
    cantidad, signal } = {}) =>
    POST('/consultas/composicion', {
      definicion, ids_persona: idsPersona, ejecucion_id: ejecucionId, dimensiones, cruce,
      umbral_pp: umbralPp, cantidad,
    }, { signal, tiempo: consultas.tiempoComposicionMs, mensajeTiempo: MENSAJE_TIEMPO_COMPOSICION }),
  tiempoComposicionMs: 55000,
};

export const MENSAJE_TIEMPO_COMPOSICION = 'La composición tardó más de lo que la pantalla '
  + 'espera y se dejó de esperar. Puede ser que la base esté ocupada: reintentá en un momento.';

/* Traducir id_persona → datos de contacto. Es la única llamada de la Fase 2
   que devuelve PII, y el backend registra cada traducción. */
export const reidentificacion = {
  resolver: (idsPersona, motivo = 'consulta') =>
    POST('/reidentificacion', { ids_persona: idsPersona, motivo }),
  registro: (consulta) => GET('/reidentificacion', consulta),
};

export const composicion = {
  ver: (panelId, { dimensiones, cruce, estado } = {}) =>
    GET(`/paneles/${panelId}/composicion`, {
      dimensiones: dimensiones?.join(','),
      cruce: cruce?.join(','),
      estado,
    }),
  /* R-ORG.2 — la composición de un ámbito: `todos`, `panel` o `carga`. El
     ámbito vuelve en la respuesta, junto al resultado. */
  verAmbito: (ambito, referencia, { dimensiones, cruce } = {}) =>
    GET('/composicion', {
      ambito,
      panel_id: ambito === 'panel' ? referencia : undefined,
      carga_id: ambito === 'carga' ? referencia : undefined,
      // R-EU.11 — convocados frente a respondentes.
      encuesta_id: ambito === 'encuesta' ? referencia : undefined,
      dimensiones: dimensiones?.join(','),
      cruce: cruce?.join(','),
    }),
  /* R-ORG.3 — el universo de referencia de toda la bóveda. Una carga no
     tiene: es un hecho del pasado y no se corrige reclutando. */
  cargarObjetivoDeTodos: (objetivos) => PUT('/composicion/todos/objetivo', { objetivos }),
  borrarObjetivoDeTodos: (dimension) =>
    DELETE('/composicion/todos/objetivo', dimension ? { dimension } : {}),
  objetivo: (panelId) => GET(`/paneles/${panelId}/objetivo`),
  cargarObjetivo: (panelId, objetivos) => PUT(`/paneles/${panelId}/objetivo`, { objetivos }),
  borrarObjetivo: (panelId, dimension) =>
    DELETE(`/paneles/${panelId}/objetivo`, dimension ? { dimension } : {}),
};

export const participacion = {
  tablero: (panelId, estadoMembresia) =>
    GET(`/paneles/${panelId}/participacion`, { estado: estadoMembresia }),
  olas: (panelId) => GET('/participacion/olas', panelId ? { panel_id: panelId } : {}),
};

export const usuarios = {
  listar: () => GET('/usuarios'),
  alta: (email, rol, nombre) => POST('/usuarios', { email, rol, nombre }),
  cambiar: (uid, cambios) => PATCH(`/usuarios/${uid}`, cambios),
  /* Un enlace nuevo para que la persona fije su clave. El del alta se
     muestra una vez y no se guarda: si se perdió, no se recupera, se genera
     otro. Es POST porque emite una credencial y deja auditoría. */
  acceso: (uid) => POST(`/usuarios/${uid}/acceso`, {}),
  auditoria: (uid) => GET('/usuarios/auditoria', uid ? { uid } : {}),
};

/* ── Fase 3 ─────────────────────────────────────────────────────── */

export const muestreo = {
  proponer: (encuestaId, { dimension = 'sexo', cantidad = 100 } = {}) =>
    POST(`/encuestas/${encuestaId}/muestreo`, { dimension, cantidad }),
  umbrales: (panelId) => GET(`/paneles/${panelId}/umbrales-fatiga`),
  guardarUmbrales: (panelId, umbrales) =>
    PUT(`/paneles/${panelId}/umbrales-fatiga`, umbrales),
};

export const calidad = {
  correr: (encuestaId) => POST(`/encuestas/${encuestaId}/calidad`, {}),
  revisar: (participacionId, calidadEstado, motivo) =>
    PATCH(`/participacion/${participacionId}/calidad`, { calidad_estado: calidadEstado, motivo }),
};

export const puntos = {
  cuenta: (idPersona) => GET(`/panelistas/${idPersona}/puntos`),
  liquidar: (encuestaId, idsPersona) =>
    POST('/puntos/liquidar', { encuesta_id: encuestaId, ids_persona: idsPersona }),
  ajustar: (idPersona, cantidad, motivo) =>
    POST('/puntos/ajustar', { id_persona: idPersona, puntos: cantidad, motivo }),
  vencer: (idPersona) => POST('/puntos/vencer', idPersona ? { id_persona: idPersona } : {}),
  bonos: (panelId, vigentes) =>
    GET(`/paneles/${panelId}/bonos`, vigentes ? { vigentes: '1' } : {}),
  crearBono: (panelId, cuerpo) => POST(`/paneles/${panelId}/bonos`, cuerpo),
};

export const premios = {
  listar: (soloDisponibles) => GET('/premios', soloDisponibles ? { disponibles: '1' } : {}),
  crear: (cuerpo) => POST('/premios', cuerpo),
  editar: (id, cambios) => PATCH(`/premios/${id}`, cambios),
};

export const canjes = {
  listar: (consulta) => GET('/canjes', consulta),
  crear: (idPersona, premioId) => POST('/canjes', { id_persona: idPersona, premio_id: premioId }),
  resolver: (id, estadoCanje, nota) => PATCH(`/canjes/${id}`, { estado: estadoCanje, nota }),
};

export const inscripciones = {
  listar: (estadoInscripcion = 'pendiente') => GET('/inscripciones', { estado: estadoInscripcion }),
  // R4.3 — con sus candidatos parecidos, para poder resolver sin buscar a mano.
  ver: (id) => GET(`/inscripciones/${id}`),
  aprobar: (id, panelId, idPersona) =>
    POST(`/inscripciones/${id}/aprobar`,
         { panel_id: panelId, id_persona: idPersona }),
  rechazar: (id, motivo) => POST(`/inscripciones/${id}/rechazar`, { motivo }),
  textos: (finalidad) => GET('/textos-consentimiento', finalidad ? { finalidad } : {}),
  publicarTexto: (finalidad, version, cuerpo) =>
    POST('/textos-consentimiento', { finalidad, version, cuerpo }),
};


/* R4.4 — por qué canal acepta cada persona que la contacten.

   Es un eje distinto del consentimiento por finalidad: ese dice si se la
   puede contactar, este dice por dónde. Para enviar hacen falta los dos. */
export const canales = {
  deLaPersona: (idPersona) => GET(`/panelistas/${idPersona}/canales`),
  otorgar: (idPersona, canal, versionTexto) =>
    PUT(`/panelistas/${idPersona}/canales/${canal}`,
        { version_texto: versionTexto, origen: 'edicion' }),
  revocar: (idPersona, canal) =>
    pedir('DELETE', `/panelistas/${idPersona}/canales/${canal}`),
};

/* R4.5 — el envío por WhatsApp Flow ya no es una sección aparte (D87): un
   mensaje de la encuesta con plantilla de botón de Flow (`mensajes`). */

/* D85 · R-CF.4 a R-CF.8 — los mensajes de una encuesta (invitación,
   recordatorios, agradecimiento) y su envío. La vista previa sale de la
   misma ruta que envía (`solo_revisar`), y el envío corre en lotes por la
   vía diferida: se sigue con `ingestas.ver`. */
export const mensajes = {
  plantillas: () => GET('/mensajes/plantillas'),
  listar: (encuestaId) => GET(`/encuestas/${encuestaId}/mensajes`),
  crear: (encuestaId, datos) => POST(`/encuestas/${encuestaId}/mensajes`, datos),
  editar: (encuestaId, mensajeId, datos) =>
    PATCH(`/encuestas/${encuestaId}/mensajes/${mensajeId}`, datos),
  borrar: (encuestaId, mensajeId) =>
    DELETE(`/encuestas/${encuestaId}/mensajes/${mensajeId}`),
  previa: (encuestaId, mensajeId, publico) =>
    POST(`/encuestas/${encuestaId}/mensajes/${mensajeId}/envio`,
         { publico, solo_revisar: true }),
  enviar: (encuestaId, mensajeId, publico) =>
    POST(`/encuestas/${encuestaId}/mensajes/${mensajeId}/envio`, { publico }),
  /* R-SEG.3 — a una persona de la convocatoria. Si ya lo recibió, la
     previa lo dice y enviar exige `confirmarReenvio`. */
  previaIndividual: (encuestaId, mensajeId, idPersona) =>
    POST(`/encuestas/${encuestaId}/mensajes/${mensajeId}/envio`,
         { publico: 'individual', id_persona: idPersona, solo_revisar: true }),
  enviarIndividual: (encuestaId, mensajeId, idPersona, confirmarReenvio = false) =>
    POST(`/encuestas/${encuestaId}/mensajes/${mensajeId}/envio`, {
      publico: 'individual', id_persona: idPersona, confirmar_reenvio: confirmarReenvio,
    }),
  /* R-SEG.2 — cada lanzamiento, sus destinatarios y su CSV (auditado). */
  lanzamientos: (encuestaId, mensajeId) =>
    GET(`/encuestas/${encuestaId}/mensajes/${mensajeId}/lanzamientos`),
  destinatarios: (encuestaId, mensajeId, trabajoId, consulta = {}) =>
    GET(`/encuestas/${encuestaId}/mensajes/${mensajeId}/lanzamientos/${trabajoId}`, consulta),
  csvDestinatarios: (encuestaId, mensajeId, trabajoId, filtro = {}) =>
    POST(`/encuestas/${encuestaId}/mensajes/${mensajeId}/lanzamientos/${trabajoId}/csv`, filtro),
  /* R-SEG.4 — a un número de prueba: no es una persona ni cuenta. */
  pruebas: (encuestaId, mensajeId) =>
    GET(`/encuestas/${encuestaId}/mensajes/${mensajeId}/pruebas`),
  enviarPrueba: (encuestaId, mensajeId, celular, nombre) =>
    POST(`/encuestas/${encuestaId}/mensajes/${mensajeId}/pruebas`, { celular, nombre }),
};

/* R3.14 — el catálogo de atributos demográficos.

   Leerlo lo puede hacer cualquiera que pueda leer: las pantallas de carga, de
   consulta y de composición lo necesitan para armar sus desplegables.
   Escribirlo es solo de admin. */
export const atributos = {
  listar: (opciones) => GET('/atributos', opciones),
  ver: (id) => GET(`/atributos/${id}`),
  crear: (cuerpo) => POST('/atributos', cuerpo),
  editar: (id, cambios) => PATCH(`/atributos/${id}`, cambios),
  eliminar: (id) => pedir('DELETE', `/atributos/${id}`),
  activar: (id, activo) => PATCH(`/atributos/${id}`, { activo }),
  agregarCategoria: (id, cuerpo) => POST(`/atributos/${id}/categorias`, cuerpo),
  editarCategoria: (id, categoriaId, cambios) =>
    PATCH(`/atributos/${id}/categorias/${categoriaId}`, cambios),
  // R3.14.h — corregido el vocabulario, se recalculan los canónicos desde el
  // valor crudo que quedó guardado. Sin volver a pedir el archivo original.
  // R-MAP.5 — con `mapeo` se corrige qué significaba cada código y se
  // recalcula desde los crudos, sin volver a subir el archivo.
  recalcular: (id, mapeo) => POST(`/atributos/${id}/recalcular`,
    mapeo ? { mapeo } : {}),
  // R7.4 — qué atributos se pueden poner como columna. No es `listar`: los
  // de categoría especial quedan fuera, y esa decisión la toma el servidor.
  columnas: () => GET('/atributos/columnas'),
  // Los atributos de un conjunto de resultados, en una sola llamada.
  deResultados: (idsPersona) =>
    POST('/resultados/atributos', { ids_persona: idsPersona }),
  // R-MAP.2 — qué categoría parece corresponderle a cada valor. Es una
  // propuesta: la pantalla la precarga y quien carga confirma.
  sugerirMapeo: (clave, valores, etiquetas) =>
    POST(`/atributos/${encodeURIComponent(clave)}/sugerir-mapeo`,
      { valores, etiquetas: etiquetas || {} }),
  auditoria: (atributoId) =>
    GET('/atributos-auditoria', atributoId ? { atributo_id: atributoId } : {}),
  deLaPersona: (idPersona) => GET(`/panelistas/${idPersona}/atributos`),
  fijarEnPersona: (idPersona, clave, valor, fechaReferencia) =>
    PUT(`/panelistas/${idPersona}/atributos/${clave}`,
        { valor, fecha_referencia: fechaReferencia }),
};

/* R3.13 — cargar individuos sin panel.

   Contra el servidor es otro camino, pero del lado de la pantalla es el
   mismo flujo que `sav`: mismo análisis, mismo mapeo, misma barra de avance.
   Por eso comparte la forma exacta de `sav.analizar`/`sav.ingestar`: la
   pantalla de ingesta elige uno u otro por el destino, sin ramificar nada
   más. */
export const cargas = {
  /* R-ORG.4 — los datos del estudio viajan con la carga y se guardan en
     ella, no copiados en cada persona. */
  crear: (nombre, descripcion, {
    fechaEstudio, publicoObjetivo, tipoDatosOrigen, tipoDatosOrigenOtro,
    modoRelevamiento, modoRelevamientoOtro, clientes, urlAlchemer, alchemerId, alchemerEnlaceId,
  } = {}) =>
    POST('/cargas', {
      nombre, descripcion,
      fecha_estudio: fechaEstudio || null,
      publico_objetivo: publicoObjetivo || null,
      // boveda/0026 — obligatorios en una carga nueva; «otro» con su
      // especificación.
      tipo_datos_origen: tipoDatosOrigen || null,
      tipo_datos_origen_otro: tipoDatosOrigenOtro || null,
      modo_relevamiento: modoRelevamiento || null,
      modo_relevamiento_otro: modoRelevamientoOtro || null,
      // R-CLI.1 — para quién se hizo el estudio; nombres, los nuevos se crean.
      clientes: clientes || [],
      // R-AU.3 — los mismos datos del estudio que «Nueva encuesta».
      url_alchemer: urlAlchemer || null,
      // R-ALC.2 (D97) — la encuesta de Alchemer elegida, si se eligió.
      ...(alchemerId ? { alchemer_id: alchemerId } : {}),
      ...(alchemerEnlaceId ? { alchemer_enlace_id: alchemerEnlaceId } : {}),
    }),
  /* R-CAR.1 — sin consulta, todas (los selectores); la sección Cargas
     filtra por temática (`tematica_id`) y busca por nombre (`q`). */
  listar: (consulta) => GET('/cargas', consulta),
  ver: (cargaId) => GET(`/cargas/${cargaId}`),
  /* D92 · R-CAN-C.2 — cancelar antes de confirmar borra la carga provisoria
     (y su encuesta automática). Seguro de repetir. */
  cancelar: (cargaId) => POST(`/cargas/${cargaId}/cancelar`, {}),
  /* R-CAR.3 — de qué otras cargas vienen sus reutilizados (conteos). */
  reutilizados: (cargaId) => GET(`/cargas/${cargaId}/reutilizados`),
  /* R-TEM.4 — deja a la carga con esa lista: `[{ nombre, origen }]`. Es el
     único camino que las escribe, antes y después de confirmar. */
  guardarTematicas: (cargaId, tematicas) =>
    PUT(`/cargas/${cargaId}/tematicas`, { tematicas }),
  /* R-TEM.5 — propone con las preguntas ya guardadas. No aplica nada. */
  proponerTematicas: (cargaId) => POST(`/cargas/${cargaId}/tematicas/propuesta`, {}),
  /* R-TEM.6 — las temáticas con sus preguntas y las preguntas guardadas de
     la carga que se les pueden asociar. */
  tematicas: (cargaId) => GET(`/cargas/${cargaId}/tematicas`),
  editar: (cargaId, cambios) => PATCH(`/cargas/${cargaId}`, cambios),
  /* R-CAN.2 (D88) — los canales declarados para la gente de la carga, su
     historial y los textos que se ofrecen. Registrar en bloque tiene vista
     previa por la misma ruta (`solo_revisar`). */
  canales: (cargaId) => GET(`/cargas/${cargaId}/canales`),
  registrarCanales: (cargaId, canales, soloRevisar = false) =>
    POST(`/cargas/${cargaId}/canales`, { canales, ...(soloRevisar ? { solo_revisar: true } : {}) }),
  // PEDIDO del celular, parte 3 — borrar una carga. La vista previa sale de
  // la misma ruta que borra (`solo_revisar`), como la revisión de una carga.
  // R-EU.10 — dar de baja a las personas que la carga creó es una opción.
  previaDeBorrado: (cargaId, darDeBajaCreadas = false) =>
    POST(`/cargas/${cargaId}/borrado`,
         { solo_revisar: true, dar_de_baja_creadas: darDeBajaCreadas }),
  borrar: (cargaId, confirmacion, darDeBajaCreadas = false) =>
    POST(`/cargas/${cargaId}/borrado`, { confirmacion, dar_de_baja_creadas: darDeBajaCreadas }),
  analizar: (cargaId, archivoBase64, opciones) =>
    subir(`/cargas/${cargaId}/analizar`,
          { archivo_base64: archivoBase64, ...(opciones?.extra || {}) }, opciones),
  ingestar: (cargaId, cuerpo, opciones) =>
    subir(`/cargas/${cargaId}/ingesta`, cuerpo, opciones),
  /* El camino sin `.sav` (csv/xlsx, que se parsean en el navegador) manda
     las filas ya leídas. Mismo endpoint y, como en `encuestas.ingestar`, el
     cuerpo viaja tal cual: ver el comentario de allá. */
  ingestarFilas: (cargaId, cuerpo, opciones) =>
    subir(`/cargas/${cargaId}/ingesta`, cuerpo, opciones),
};

/* R-TEM — el vocabulario compartido de temáticas, con cuántas cargas usa
   cada una: el autocompletado del editor y el filtro de la sección Cargas. */
/* R-LN — la lista negra. Agregar y sacar piden motivo; el historial es lo
   que corresponde en un pedido de acceso. El panelista no ve nada de esto. */
export const listaNegra = {
  agregar: (idPersona, categoria, detalle) =>
    POST(`/panelistas/${idPersona}/lista-negra`, { categoria, detalle }),
  sacar: (idPersona, motivo) =>
    POST(`/panelistas/${idPersona}/lista-negra/remocion`, { motivo }),
  historial: (idPersona) => GET(`/panelistas/${idPersona}/lista-negra`),
  listar: (consulta) => GET('/lista-negra', consulta),
};

/* R-CLI — el vocabulario de clientes, para autocompletar. Confidencial: no
   llega al portal ni a COLOQUIO. */
export const clientes = {
  listar: (q) => GET('/clientes', q ? { q } : undefined),
};

export const tematicas = {
  listar: () => GET('/tematicas'),
  /* R-TEM.12 / R-TEM.14 — lo que ofrece el filtro de Consultas: por área,
     con cuántas personas, y sin las que no tiene nadie. Solo lee. */
  filtro: () => GET('/tematicas/filtro'),
  /* R-TEM.14 — las temáticas de cada carga que no tiene nadie. */
  sinPersonas: () => GET('/tematicas/sin-personas'),
  /* R-TEM.7 a R-TEM.10 — la taxonomía: se lee guardada; Claude propone y
     nada se guarda sin que el analista lo confirme. */
  taxonomia: () => GET('/tematicas/taxonomia'),
  proponerTaxonomia: () => POST('/tematicas/taxonomia/propuesta', {}),
  guardarTaxonomia: (areas) => PUT('/tematicas/taxonomia', { areas }),
  proponerReorganizacion: () => POST('/tematicas/taxonomia/reorganizacion', {}),
  aplicarOperacion: (operacion) => POST('/tematicas/taxonomia/operaciones', { operacion }),
  cambios: () => GET('/tematicas/taxonomia/cambios'),
};

/* Fase 8 — calidad del dato semántico. Todo lo de acá **propone**: las
   decisiones viajan después, en las preguntas de la ingesta o del
   reproceso, y solo si el analista las eligió. */
export const calidadDato = {
  // El diagnóstico de un .csv/.xlsx, que se lee en el navegador. El de un
  // .sav llega en la respuesta de `sav.analizar`.
  diagnostico: (cuerpo) => POST('/calidad/diagnostico', cuerpo),
  // R8.8 — cómo va a quedar el texto embebido. Lo calcula el servidor con
  // la misma función que la ingesta: una copia en JavaScript divergiría.
  vistaPrevia: (preguntas, muestras) =>
    POST('/calidad/vista-previa', { preguntas, muestras }),
};

/* R8.9 — corregir un estudio ya ingestado sin volver a subir el archivo.
   La misma ruta revisa (`solo_revisar`) y ejecuta, como la importación. */
export const reproceso = {
  preguntasDeEncuesta: (encuestaId) => GET(`/encuestas/${encuestaId}/preguntas`),
  preguntasDeCarga: (cargaId) => GET(`/cargas/${cargaId}/preguntas`),
  deEncuesta: (encuestaId, cuerpo) => POST(`/encuestas/${encuestaId}/reproceso`, cuerpo),
  deCarga: (cargaId, cuerpo) => POST(`/cargas/${cargaId}/reproceso`, cuerpo),
};

export const exportacion = {
  csvIdentificado: (reidentificacionResuelta, resultado) =>
    POST('/consultas/csv-identificado', {
      reidentificacion: reidentificacionResuelta, resultado,
    }),
};

export const panelDesdeConsulta = (nombre, resultado, definicion, descripcion,
  { incluirListaNegra = false } = {}) =>
  POST('/paneles/desde-consulta', {
    nombre, resultado, definicion, descripcion,
    // R-LN.2 — afuera por defecto; incluirlos lo decide quien gestiona la lista.
    incluir_lista_negra: incluirListaNegra,
  });

/* ── Fase 4 · 4B — Inteligencia ─────────────────────────────────────── */

/* R4.1.a — el historial de atributos.

   `deLaPersona` sin `momento` sigue devolviendo los valores vigentes, que es
   el comportamiento de siempre. Con `momento` devuelve los de esa fecha, y
   ahí los derivados también: la edad en una ola de 2024 es la de 2024. */
export const historial = {
  deLaPersona: (idPersona, clave) =>
    GET(`/panelistas/${idPersona}/atributos/historial`, clave ? { clave } : {}),
  atributosA: (idPersona, momento) =>
    GET(`/panelistas/${idPersona}/atributos`, { momento }),
  /* La composición de una ola pasada. Se puede pedir por fecha o por
     encuesta, que es como lo piensa un analista: no «al 1 de marzo» sino
     «como estaba cuando salimos a campo». */
  composicionDe: (panelId, { momento, encuesta, dimensiones }) =>
    GET(`/paneles/${panelId}/composicion`, {
      momento, encuesta, dimensiones: (dimensiones || []).join(',') || undefined,
    }),
};

/* R4.1.b — series comparables entre olas.

   `sugerencias` **propone**: nada entra a la serie hasta que alguien llama a
   `agregarPregunta`. Por eso son dos llamadas y no una. */
export const series = {
  listar: (inactivas) => GET('/series', inactivas ? { inactivas: '1' } : {}),
  ver: (clave) => GET(`/series/${clave}`),
  crear: (cuerpo) => POST('/series', cuerpo),
  editar: (clave, cambios) => PATCH(`/series/${clave}`, cambios),
  agregarCategoria: (clave, categoria) =>
    POST(`/series/${clave}/categorias`, categoria),
  agregarPregunta: (clave, preguntaId, mapeo, origen) =>
    POST(`/series/${clave}/preguntas`,
         { pregunta_id: preguntaId, mapeo, origen }),
  quitarPregunta: (clave, preguntaId) =>
    pedir('DELETE', `/series/${clave}/preguntas/${preguntaId}`),
  mapear: (clave, preguntaId, mapeo) =>
    PUT(`/series/${clave}/preguntas/${preguntaId}/mapeo`, { mapeo }),
  sugerencias: (clave, preguntaId) =>
    GET(`/series/${clave}/sugerencias`,
        preguntaId ? { pregunta_id: preguntaId } : {}),
  transiciones: (clave, desde, hasta) =>
    GET(`/series/${clave}/transiciones`, { desde, hasta }),
  auditoria: (clave) => GET(`/series/${clave}/auditoria`),
  /* Las preguntas del corpus, para elegir la primera de una serie. La
     primera no se puede sugerir: sin una de referencia no hay contra qué
     comparar. */
  preguntasDisponibles: (clave) => GET('/preguntas', clave ? { serie: clave } : {}),
};

/* R4.1.c — la línea de tiempo de una persona.

   Es una reidentificación y el backend la registra: no hay que hacer nada
   acá, pero conviene saberlo antes de llamarla desde cualquier lado. */
export const longitudinal = {
  dePersona: (idPersona) => GET(`/panelistas/${idPersona}/longitudinal`),
};

/* R4.2 — optimizador de muestreo. Propone; convocar sigue siendo explícito. */
export const optimizador = {
  optimizar: (encuestaId, { dimension, cantidad, canal, estado }) =>
    GET(`/encuestas/${encuestaId}/optimizar`,
        { dimension, cantidad, canal, estado }),
  comparar: (encuestaId, { dimension, cantidad, canal }) =>
    GET(`/encuestas/${encuestaId}/optimizar/comparar`,
        { dimension, cantidad, canal }),
  pesos: (panelId) => GET(`/paneles/${panelId}/pesos-optimizador`),
  guardarPesos: (panelId, pesos) =>
    PUT(`/paneles/${panelId}/pesos-optimizador`, pesos),
};

/* R-ALC (D97) — buscar en la cuenta de Alchemer y ver una encuesta (sus
   enlaces y si guarda el parámetro del panelista). No guardan nada. */
export const alchemer = {
  /* D99 — los pedidos que llaman a Alchemer tienen tiempo máximo
     (R-ALB.3): el del servidor (20 s por llamada) más margen. La búsqueda
     es contra el catálogo y no llama a Alchemer. Se puede achicar en las
     pruebas. */
  tiempoMs: 30000,
  // R-ALB.2 — contra el catálogo local: activas por defecto, `todas` incluye cerradas.
  buscar: (q, todas = false) => GET('/alchemer/encuestas',
    { ...(q ? { q } : {}), ...(todas ? { todas: 1 } : {}) }),
  // R-ALB.1 — la URL pegada, el id o lo elegido del catálogo: una llamada.
  resolver: (texto) => POST('/alchemer/resolver', { texto }, { tiempo: alchemer.tiempoMs }),
  // R-ALB.5 — los enlaces de una encuesta: una llamada.
  enlaces: (alchemerId) => GET(`/alchemer/encuestas/${encodeURIComponent(alchemerId)}/enlaces`,
    {}, { tiempo: alchemer.tiempoMs }),
  // R-ALB.2 — «Actualizar» el catálogo (en segundo plano) y su avance.
  sincronizar: () => POST('/alchemer/sincronizacion', {}),
  sincronizacion: () => GET('/alchemer/sincronizacion'),
};

/* R-WA (D98) — la bandeja de WhatsApp: grupos, respuestas y comentarios,
   la exportación (registrada) y reprocesar los avisos que fallaron. */
export const bandejaWhatsapp = {
  grupos: () => GET('/whatsapp/flows'),
  respuestas: (consulta) => GET('/whatsapp/respuestas', consulta),
  comentarios: (consulta) => GET('/whatsapp/comentarios', consulta),
  exportar: (filtro) => POST('/whatsapp/exportacion', filtro),
  reprocesar: () => POST('/whatsapp/avisos/reprocesar', {}),
};
