/* Cumplimiento — el invariante de privacidad, visible.

   Cuatro cosas: la auditoría de que el store semántico no tiene columnas de
   PII, el estado de las migraciones de las dos bases, las bajas cuyo borrado
   semántico quedó pendiente de confirmar, y el detalle de qué implica cada
   retiro de consentimiento.

   El estado del esquema está acá y no en Configuración porque es la pantalla
   que ya se usa para verificar que el sistema está sano, y porque una
   migración sin aplicar es exactamente eso: una parte del sistema que no está
   donde se cree que está. */

import * as api from '../api.js';
import {
  buscadorDePagina, esc, encabezado, vacio, cargando, toast, activarTokens,
  fechaHora, token, alerta,
} from '../ui.js';

// D108 — busca en lo suyo si ya se cambió de página.
const pantalla = buscadorDePagina();
const { $, $$ } = pantalla;

let contexto = {};

export async function render(main, ctx) {
  pantalla.usar(main);
  contexto = ctx;
  main.innerHTML = encabezado('Cumplimiento', 'y privacidad',
    'Separación de stores, retiros de consentimiento y bajas pendientes.') + `
    <div class="grid-2">
      <div class="stack">
        <div class="card">
          <div class="card-header"><span class="card-header-title">Auditoría del store semántico</span>
            <button class="btn btn-outline btn-sm" id="auditar">Auditar ahora</button></div>
          <div class="card-body"><div id="auditoria">${cargando('12vh')}</div></div>
        </div>

        <div class="card">
          <div class="card-header"><span class="card-header-title">Esquema de las dos bases</span>
            <button class="btn btn-outline btn-sm" id="ver-esquema">Revisar</button></div>
          <div class="card-body"><div id="esquema">${cargando('12vh')}</div></div>
        </div>

        <!-- R4.3/R4.5 — las tres condiciones externas del bloque de
             contacto. Van acá porque su ausencia no es un detalle técnico:
             sin proveedor de códigos la landing no se puede anunciar, y sin
             credenciales de Meta no se puede enviar. -->
        <div class="card">
          <div class="card-header">
            <span class="card-header-title">Contacto: landing y WhatsApp</span>
            <button class="btn btn-outline btn-sm" id="ver-contacto">Revisar</button></div>
          <div class="card-body"><div id="contacto">${cargando('12vh')}</div></div>
        </div>

        <div class="card">
          <div class="card-header"><span class="card-header-title">Bajas con borrado semántico pendiente</span>
            <button class="btn btn-outline btn-sm" id="reintentar">Reintentar</button></div>
          <div class="card-body tight"><div id="pendientes">${cargando('12vh')}</div></div>
        </div>

        <!-- R5.3 — la bóveda tiene más de un consumidor. Una baja le genera
             un pendiente a cada uno, y la baja en la bóveda no espera a
             ninguno: se completa igual y el pendiente queda abierto hasta que
             ese sistema confirme. Este panel es el tablero del DPO. -->
        <div class="card">
          <div class="card-header"><span class="card-header-title">Bajas sin confirmar por consumidor</span>
            <button class="btn btn-outline btn-sm" id="ver-borrados">Revisar</button></div>
          <div class="card-body tight"><div id="borrados">${cargando('12vh')}</div></div>
        </div>

        ${puedeCumplimiento() ? `<!-- D92 · R-CAN-C.3 — la carga nace provisoria
             y cancelar la borra; lo que se abandonó cerrando la pestaña se
             limpia a las 24 h, al iniciar cada carga nueva o desde acá. -->
        <div class="card">
          <div class="card-header"><span class="card-header-title">Cargas provisorias abandonadas</span>
            <button class="btn btn-outline btn-sm" id="limpiar-provisorias">Limpiar ahora</button></div>
          <div class="card-body"><div id="provisorias">${cargando('8vh')}</div></div>
        </div>` : ''}
      </div>

      <div class="stack">
        <div class="card">
          <div class="card-header"><span class="card-header-title">Qué implica cada retiro</span></div>
          <div class="card-body stack">
            <div class="aviso">
              <h4>Uso semántico</h4>
              <p>Se borran los embeddings del store semántico. La persona sigue en el panel y
              puede seguir siendo convocada: son finalidades separadas.</p>
            </div>
            <div class="aviso">
              <h4>Contacto y participación</h4>
              <p>Sale del muestreo: se dan de baja sus membresías. Sus embeddings quedan,
              porque los consintió por separado.</p>
            </div>
            <div class="aviso grave">
              <h4>Baja total</h4>
              <p>Cascada completa: se borra la PII de la bóveda, se borran los
              embeddings del store semántico y sale de todos los paneles.</p>
              <p>Queda una lápida con el token opaco —que no es PII— para poder probar
              que el retiro se atendió. El borrado en la bóveda no espera al store semántico: si el semántico
              falla, la baja se completa igual y queda listada acá para reintentar.</p>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-header"><span class="card-header-title">La regla que no se negocia</span></div>
          <div class="card-body">
            <p class="small">La PII vive solo en el store de bóveda. Al store semántico viaja únicamente
            el <code>id_persona</code>, el <code>ref_estudio</code>, el texto de la respuesta
            ya despersonalizado y su embedding.</p>
            <p class="small" style="margin-top:0.7rem">El control es triple. La base
            <strong>rechaza en el momento</strong> cualquier columna con nombre de PII que se
            intente crear del lado semántico, venga por donde venga. Antes de eso, el chequeo
            previo al despliegue lee los archivos de migración y no deja pasar una que la
            declare. Y cada escritura hacia el store semántico pasa por una validación que
            aborta la operación si detecta una clave de PII, que es lo único que ve la PII
            escondida adentro de un <code>jsonb</code>.</p>
            <p class="small" style="margin-top:0.7rem">Las excepciones legítimas
            —<code>nombre</code> en cuestionario, pregunta y serie, que son metadatos del
            estudio y no de la persona— están declaradas en la base con su motivo. La salida
            no es apagar el guardia.</p>
          </div>
        </div>
      </div>
    </div>

    ${puedeCumplimiento() ? `<!-- R-AUD.1 — cada «ver quiénes son», ficha abierta o
         exportación con datos quedó registrada desde siempre; esto la muestra. -->
    <div class="card" style="margin-top:1.25rem">
      <div class="card-header">
        <span class="card-header-title">Reidentificaciones</span>
        <span class="small muted">quién vio los datos de quién, cuándo y por qué</span>
      </div>
      <div class="card-body">
        <div id="reid-filtros" style="display:flex;flex-wrap:wrap;gap:.75rem;align-items:flex-end">
          <div class="form-group" style="margin:0;flex:1 1 180px"><label>Usuario</label>
            <input type="text" class="finput" name="actor" placeholder="correo" /></div>
          <div class="form-group" style="margin:0;flex:1 1 220px"><label>Panelista</label>
            <input type="text" class="finput" name="panelista"
                   placeholder="documento, correo o id" /></div>
          <div class="form-group" style="margin:0;flex:0 1 170px"><label>Desde</label>
            <input type="date" name="desde" /></div>
          <div class="form-group" style="margin:0;flex:0 1 170px"><label>Hasta</label>
            <input type="date" name="hasta" /></div>
          <button class="btn btn-outline" id="reid-filtrar">Filtrar</button>
        </div>
      </div>
      <div class="card-body tight"><div id="reidentificaciones">${cargando('12vh')}</div></div>
    </div>` : ''}`;

  $('#auditar').onclick = cargarAuditoria;
  $('#ver-esquema').onclick = cargarEsquema;
  $('#ver-contacto').onclick = cargarContacto;
  $('#reintentar').onclick = reintentar;
  $('#ver-borrados').onclick = cargarBorrados;
  if (puedeCumplimiento()) {
    $('#limpiar-provisorias').onclick = limpiarProvisorias;
    $('#reid-filtrar').onclick = () => { filtroReid.desde_fila = 0; cargarReidentificaciones(); };
  }
  await Promise.all([cargarAuditoria(), cargarEsquema(), cargarContacto(),
                     cargarPendientes(), cargarBorrados(),
                     puedeCumplimiento() ? cargarProvisorias() : null,
                     puedeCumplimiento() ? cargarReidentificaciones() : null]);
}

/* ── D92 · R-CAN-C.3 · La limpieza de cargas provisorias ──────────

   Una carga se crea en el primer paso del flujo y queda provisoria hasta que
   se confirma su ingesta. Cancelar la borra; cerrar la pestaña no avisa al
   servidor, así que lo abandonado más de 24 horas sin trabajo de ingesta se
   borra al iniciar cada carga nueva, o desde acá. Cada corrida queda
   registrada, también cuando no había nada. */
async function cargarProvisorias() {
  const contenedor = $('#provisorias');
  if (!contenedor) return;
  try {
    const d = await api.cumplimiento.provisorias();
    contenedor.innerHTML = `
      <p class="small">Hoy hay <strong>${d.provisorias}</strong> carga(s) provisoria(s)
        —en curso o abandonadas—; <strong>${d.abandonadas}</strong> con más de ${d.horas}
        horas. La limpieza corre sola al iniciar cada carga nueva.</p>
      ${d.items.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Cuándo</th><th>Por</th><th class="num">Cargas</th><th class="num">Encuestas</th></tr></thead>
        <tbody>${d.items.map((l) => `<tr>
          <td class="small">${esc(fechaHora(l.ejecutada_en))}</td>
          <td class="small">${l.disparada_por === 'manual'
            ? `a mano · ${esc(l.actor || '')}` : 'al iniciar una carga'}</td>
          <td class="num">${l.cargas_eliminadas}</td>
          <td class="num">${l.encuestas_eliminadas}</td></tr>`).join('')}</tbody>
      </table></div>` : '<p class="small muted">Todavía no corrió ninguna limpieza.</p>'}`;
  } catch (error) {
    contenedor.innerHTML = alerta(error.message);
  }
}

async function limpiarProvisorias() {
  try {
    const r = await api.cumplimiento.limpiarProvisorias();
    toast(`Limpieza: ${r.cargas_eliminadas} carga(s) y ${r.encuestas_eliminadas} `
      + 'encuesta(s) eliminadas.', 'ok');
    await cargarProvisorias();
  } catch (error) {
    toast(error.message, 'error');
  }
}

/* ── R-AUD.1 · Reidentificaciones ─────────────────────────────────

   Por evento: una llamada que tradujo diez ids a datos es una fila, con
   «a 10 personas» y la forma de ver cuáles. Los ids son tokens: ver quién
   es cada uno es abrir su ficha, que también queda registrado. El filtro
   por panelista es la pregunta de un pedido de acceso: «¿quién vio mis
   datos?». */
const filtroReid = { desde_fila: 0, limite: 25 };

async function cargarReidentificaciones() {
  const contenedor = $('#reidentificaciones');
  if (!contenedor) return;
  contenedor.innerHTML = cargando('12vh');
  const filtros = {};
  $$('#reid-filtros [name]').forEach((campo) => {
    if (campo.value.trim()) filtros[campo.name] = campo.value.trim();
  });
  try {
    const { total, items } = await api.reidentificacion.registro({
      eventos: 1, ...filtros, limite: filtroReid.limite, desde_fila: filtroReid.desde_fila,
    });
    if (!items.length) {
      contenedor.innerHTML = vacio(Object.keys(filtros).length
        ? 'Ninguna reidentificación coincide con el filtro.'
        : 'Todavía no se reidentificó a nadie.', '🔍');
      return;
    }
    const paginas = Math.max(1, Math.ceil(total / filtroReid.limite));
    const pagina = Math.floor(filtroReid.desde_fila / filtroReid.limite) + 1;
    contenedor.innerHTML = `<div class="table-wrap"><table>
      <thead><tr><th>Cuándo</th><th>Quién</th><th>Motivo</th><th class="num">Personas</th><th></th></tr></thead>
      <tbody>${items.map((e, i) => `<tr>
        <td class="small">${esc(fechaHora(e.creado_en))}</td>
        <td class="small">${esc(e.actor_email || e.actor_uid)}</td>
        <td><strong>${esc(e.motivo_etiqueta)}</strong>
          ${e.contexto?.ruta ? `<div class="small muted mono">${esc(e.contexto.ruta)}</div>` : ''}</td>
        <td class="num">${e.personas}</td>
        <td class="right"><button class="btn btn-outline btn-sm" data-cuales="${i}">Ver cuáles</button></td>
      </tr>
      <tr data-detalle="${i}" style="display:none"><td colspan="5">
        <div class="alias-lista">${e.ids_persona.map((id) =>
          `<a href="#" data-ficha="${esc(id)}" title="Abrir su ficha (queda registrado)">${token(id, id.slice(0, 13))}</a>`).join(' ')}</div>
      </td></tr>`).join('')}</tbody></table></div>
      <div class="paginacion">
        <span class="p-info">Página ${pagina} de ${paginas} · ${total} evento(s)</span>
        <div class="toolbar">
          <button class="btn btn-outline btn-sm" id="reid-anterior" ${pagina <= 1 ? 'disabled' : ''}>← Anterior</button>
          <button class="btn btn-outline btn-sm" id="reid-siguiente" ${pagina >= paginas ? 'disabled' : ''}>Siguiente →</button>
        </div>
      </div>`;
    $$('[data-cuales]', contenedor).forEach((boton) => {
      boton.onclick = () => {
        const fila = $(`[data-detalle="${boton.dataset.cuales}"]`, contenedor);
        fila.style.display = fila.style.display === 'none' ? '' : 'none';
      };
    });
    $$('[data-ficha]', contenedor).forEach((enlace) => {
      enlace.onclick = (e) => {
        e.preventDefault();
        contexto.irA('panelistas', { idPersona: enlace.dataset.ficha });
      };
    });
    $('#reid-anterior').onclick = () => {
      filtroReid.desde_fila = Math.max(0, filtroReid.desde_fila - filtroReid.limite);
      cargarReidentificaciones();
    };
    $('#reid-siguiente').onclick = () => {
      filtroReid.desde_fila += filtroReid.limite;
      cargarReidentificaciones();
    };
  } catch (error) {
    contenedor.innerHTML = alerta(error.message);
  }
}

/* Las migraciones se aplican a mano contra cada instancia de Cloud SQL. Una
   que no se aplicó no se nota hasta que alguien entra a la pantalla que la
   necesitaba, y ahí falla con un error del servidor que no dice nada. Este
   panel lo adelanta. */
async function cargarContacto() {
  const contenedor = $('#contacto');
  if (!contenedor) return;
  contenedor.innerHTML = cargando('12vh');
  try {
    const estado = await api.cumplimiento.contacto();
    const avisos = [
      ...estado.verificacion.avisos,
      ...estado.desafio.avisos,
      ...estado.whatsapp.avisos,
    ];
    contenedor.innerHTML = `
      ${avisos.length
        ? `<div class="alert alert-warn">
             <strong>Hay cosas sin configurar.</strong>
             <ul style="margin:.4rem 0 0 1.1rem">
               ${avisos.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>
           </div>`
        : `<div class="alert alert-success">La landing está endurecida y el
             canal de WhatsApp está configurado.</div>`}
      <dl class="kv">
        <dt>Envío de correos</dt>
        <dd>${estado.verificacion.envia_de_verdad
          ? `sí, por <code>${esc(estado.verificacion.proveedor_envio)}</code>`
          : `<span class="muted">no sale nada (proveedor
             <code>${esc(estado.verificacion.proveedor_envio)}</code>): el portal y la
             landing informan un problema de configuración</span>`}</dd>
        ${estado.verificacion.smtp ? `
        <dt>Remitente</dt>
        <dd>${esc(estado.verificacion.smtp.remitente)}
          <div class="small muted">${esc(estado.verificacion.smtp.host)}:${estado.verificacion.smtp.puerto}
            como ${esc(estado.verificacion.smtp.usuario)} ·
            contraseña de aplicación ${estado.verificacion.smtp.clave_configurada
              ? 'cargada' : '<strong>falta</strong>'}
            ${estado.verificacion.smtp.reply_to
              ? ` · responde a ${esc(estado.verificacion.smtp.reply_to)}` : ' · sin Reply-To'}</div></dd>` : ''}
        ${estado.verificacion.envios ? `
        <dt>Últimas 24 h</dt>
        <dd>${estado.verificacion.envios.ultimas_24h} enviado(s) de un tope de
          ${estado.verificacion.envios.tope_diario} por día ·
          ${estado.verificacion.envios.fallidos_24h} fallido(s)</dd>` : ''}
        <dt>Modo desarrollo</dt>
        <dd>${estado.verificacion.modo_desarrollo
          ? '<strong>encendido</strong>: el código y el enlace vuelven en la respuesta'
          : 'apagado'}</dd>
        <dt>Desafío anti-bot</dt>
        <dd>${estado.desafio.activo
          ? `<code>${esc(estado.desafio.proveedor)}</code>`
          : '<span class="muted">sin configurar</span>'}</dd>
        <dt>WhatsApp</dt>
        <dd>${estado.whatsapp.configurado
          ? 'credenciales presentes'
          : `<span class="muted">faltan ${estado.whatsapp.faltan.join(', ')}</span>`}</dd>
      </dl>
      ${puedeCumplimiento() ? `
      <div style="margin-top:1rem">
        <div class="small td-strong">Correo de prueba</div>
        <p class="small muted">Manda un correo de verdad, sin crear un panelista. Es la
          forma de comprobar la contraseña de aplicación, el remitente y que la
          función llegue a <code>smtp.gmail.com</code> desde Cloud Run.</p>
        <div class="toolbar">
          <input class="finput" id="correo-prueba" type="email"
                 placeholder="dirección@equipos.com.uy" style="max-width:280px">
          <button class="btn btn-dark btn-sm" id="mandar-prueba">Enviar prueba</button>
          <span class="small" id="resultado-prueba"></span>
        </div>
      </div>
      <div style="margin-top:1rem">
        <div class="toolbar">
          <span class="small td-strong">Envíos</span>
          <span class="toolbar-spacer"></span>
          <select class="fselect" id="estado-envios" style="max-width:160px">
            <option value="fallido">Fallidos</option>
            <option value="todos">Todos</option>
          </select>
        </div>
        <div id="envios">${cargando('6vh')}</div>
      </div>` : ''}`;
    if (puedeCumplimiento()) {
      $('#mandar-prueba').onclick = mandarPrueba;
      $('#estado-envios').onchange = cargarEnvios;
      cargarEnvios();
    }
  } catch (error) {
    contenedor.innerHTML = alerta(error.message);
  }
}

/* R-MAIL.4 — la prueba y el registro de envíos listan direcciones y mandan
   correo desde la cuenta de Equipos: los ve quien tiene `cumplimiento`. */
function puedeCumplimiento() {
  return ['admin', 'dpo'].includes(contexto.actor?.rol);
}

async function mandarPrueba() {
  const destino = $('#correo-prueba').value.trim();
  const caja = $('#resultado-prueba');
  if (!destino) { caja.textContent = 'Escribí una dirección.'; return; }
  caja.textContent = 'Enviando…';
  try {
    const salida = await api.cumplimiento.correoPrueba(destino);
    caja.innerHTML = salida.enviado
      ? `✓ Enviado a ${esc(salida.destino)} en ${salida.ms} ms. Revisá que haya
         llegado, y que no esté en spam.`
      : `<span style="color:var(--err,#b91c1c)">No salió: ${esc(salida.motivo)}</span>`;
  } catch (error) {
    caja.innerHTML = `<span style="color:var(--err,#b91c1c)">${esc(error.message)}</span>`;
  }
  cargarEnvios();
}

async function cargarEnvios() {
  const caja = $('#envios');
  if (!caja) return;
  try {
    const salida = await api.cumplimiento.envios($('#estado-envios')?.value || 'fallido');
    const dias = salida.por_dia.slice(0, 7);
    caja.innerHTML = `
      ${dias.length ? `<p class="small muted">Por día (tope ${salida.tope_diario}):
        ${dias.map((d) => `${esc(d.dia)}: ${d.enviados} enviado(s)${d.fallidos
          ? `, ${d.fallidos} fallido(s)` : ''}`).join(' · ')}</p>` : ''}
      ${salida.items.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Cuándo</th><th>Destinatario</th><th>Tipo</th><th>Estado</th><th>Motivo</th></tr></thead>
        <tbody>${salida.items.map((e) => `<tr>
          <td class="small">${esc(fechaHora(e.creado_en))}</td>
          <td class="small">${esc(e.destinatario)}</td>
          <td class="small">${esc(e.tipo)}</td>
          <td><span class="est ${e.estado === 'enviado' ? 'est-vigente' : 'est-retirado'}">${esc(e.estado)}</span></td>
          <td class="small">${esc(e.motivo || '—')}${e.intentos > 1 ? ` <span class="muted">(${e.intentos} intentos)</span>` : ''}</td>
        </tr>`).join('')}</tbody></table></div>`
        : '<p class="small muted">No hay envíos para mostrar.</p>'}`;
  } catch (error) {
    caja.innerHTML = alerta(error.message);
  }
}

async function cargarEsquema() {
  const contenedor = $('#esquema');
  if (!contenedor) return;
  contenedor.innerHTML = cargando('12vh');
  let estado;
  try {
    estado = await api.cumplimiento.esquema();
  } catch (error) {
    // La ruta devuelve 500 cuando falta algo: el cuerpo trae el detalle.
    estado = error.cuerpo?.migraciones ? error.cuerpo : null;
    if (!estado) { contenedor.innerHTML = alerta(error.message); return; }
  }

  if (estado.completo) {
    contenedor.innerHTML = `
      <div class="alert alert-success">
        Las dos bases tienen aplicadas todas las migraciones que el sistema espera.
      </div>
      <p class="small muted">${['boveda', 'semantica'].map((s) =>
        `${s}: ${estado[s].migraciones.length} migración(es)`).join(' · ')}</p>`;
    return;
  }

  contenedor.innerHTML = `
    <div class="alert alert-error">
      Faltan migraciones por aplicar. Las pantallas que dependan de lo que falta
      van a fallar hasta que se apliquen.
    </div>
    ${['boveda', 'semantica'].map((store) => {
      const faltan = estado[store].migraciones.filter((m) => !m.aplicada);
      if (!faltan.length) return '';
      return `<div style="margin-bottom:.7rem">
        <div class="small td-strong">Store ${esc(store)}</div>
        <ul style="margin-left:1.1rem;font-size:0.82rem">
          ${faltan.map((m) => `<li><code>${esc(m.migracion)}</code>
            <span class="muted">— falta ${m.faltantes.map((f) => `<code>${esc(f)}</code>`).join(', ')}</span>
          </li>`).join('')}
        </ul>
      </div>`;
    }).join('')}
    <p class="small muted">Se aplican con <code>psql</code> contra la instancia
    correspondiente; los comandos exactos están en el manual de despliegue de
    cada fase.</p>`;
}

async function cargarAuditoria() {
  const contenedor = $('#auditoria');
  if (!contenedor) return;
  contenedor.innerHTML = cargando('12vh');
  try {
    const resultado = await api.cumplimiento.auditoriaPii();
    contenedor.innerHTML = resultado.limpio
      ? `<div class="alert alert-success">
           0 columnas de PII en el store semántico. El esquema está limpio.
         </div>
         <p class="small muted">Se revisan todas las tablas del esquema semántico contra la
         lista de campos identificatorios de la bóveda y sus sinónimos habituales.</p>`
      : `<div class="alert alert-error">
           Se encontraron ${resultado.hallazgos.length} columna(s) de PII en el store semántico.
         </div>
         <ul style="margin-left:1.1rem;font-size:0.82rem">
           ${resultado.hallazgos.map((h) => `<li><code>${esc(h.tabla)}.${esc(h.columna)}</code></li>`).join('')}
         </ul>`;
  } catch (error) {
    contenedor.innerHTML = alerta(error.message);
  }
}

async function cargarPendientes() {
  const contenedor = $('#pendientes');
  if (!contenedor) return;
  const { items } = await api.cumplimiento.pendientes();
  if (!items.length) {
    contenedor.innerHTML = vacio('Ninguna baja quedó a medias.', '✅');
    return;
  }
  contenedor.innerHTML = `
    <div class="table-wrap"><table>
      <thead><tr><th>Identificador</th><th>Motivo</th><th>Baja en la bóveda</th><th>Error</th></tr></thead>
      <tbody>${items.map((b) => `
        <tr>
          <td>${token(b.id_persona)}</td>
          <td class="small">${esc(b.motivo)}${b.finalidad ? ` · ${esc(b.finalidad)}` : ''}</td>
          <td class="small">${fechaHora(b.borrado_local_en)}</td>
          <td class="small td-muted">${esc(b.semantica_error || 'sin confirmar')}</td>
        </tr>`).join('')}</tbody></table></div>`;
  activarTokens(contenedor);
}

/* R5.3 — el número que importa no es cuántas hay sino hace cuánto está
   abierta la más vieja: una baja que lleva semanas sin confirmar no es una
   tarea atrasada, es un incumplimiento. Por eso el aviso mira los días y no
   la cantidad. */
const DIAS_QUE_PREOCUPAN = 7;

async function cargarBorrados() {
  const contenedor = $('#borrados');
  if (!contenedor) return;
  contenedor.innerHTML = cargando('12vh');
  try {
    const { items, mas_vieja_dias: dias } = await api.cumplimiento.borrados();
    if (!items.length) {
      contenedor.innerHTML = vacio(
        'Todos los sistemas confirmaron las bajas que les tocaban.', '✅');
      return;
    }
    contenedor.innerHTML = `
      <div class="alert ${dias >= DIAS_QUE_PREOCUPAN ? 'alert-error' : 'alert-warn'}">
        ${items.length} baja(s) sin confirmar. La más vieja lleva
        ${dias} día(s) abierta.
        ${dias >= DIAS_QUE_PREOCUPAN
          ? ' Conviene contactar al responsable técnico del sistema.'
          : ''}
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>Identificador</th><th>Sistema</th><th>Alcance</th>
          <th>Días</th><th>Último error</th></tr></thead>
        <tbody>${items.map((b) => `
          <tr>
            <td>${token(b.id_persona)}</td>
            <td class="small">${esc(b.sistema_nombre || b.sistema)}
              ${b.contacto_tecnico
                ? `<div class="td-muted">${esc(b.contacto_tecnico)}</div>` : ''}</td>
            <td class="small">${esc(b.finalidad || b.alcance)}</td>
            <td class="small">${b.dias_abierto}</td>
            <td class="small td-muted">${esc(b.ultimo_error
              || (b.intentos ? `${b.intentos} intento(s)` : 'sin intentos'))}</td>
          </tr>`).join('')}</tbody></table></div>`;
    activarTokens(contenedor);
  } catch (error) {
    contenedor.innerHTML = alerta(error.message);
  }
}

async function reintentar() {
  try {
    const { resultados } = await api.cumplimiento.reintentar();
    const errores = resultados.filter((r) => r.estado === 'error').length;
    toast(errores
      ? `${resultados.length - errores} confirmadas, ${errores} siguen fallando.`
      : `${resultados.length} baja(s) confirmadas del lado semántico.`,
      errores ? 'err' : 'ok');
    await Promise.all([cargarPendientes(), cargarBorrados()]);
  } catch (error) {
    toast(error.message, 'err');
  }
}
