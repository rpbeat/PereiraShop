import { collection, doc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { auth, db } from '../lib/firebase';
import { uploadImage } from '../lib/storage';
import { SIZES_ADULT, SIZES_KIDS, STATUSES, STATUS_LABELS, type Customer, type Order, type OrderItem, type OrderStatus, type Patch, type Product } from '../lib/types';
import { esc, fmtDate, ocupado, orderCode, toast } from '../lib/ui';
import { itemMessage } from '../lib/whatsapp';
import { calcularTotal, fmtEur, precoSugerido, temPreco } from '../lib/precos';
import { precosBase } from './calculadora';
import { obterContas, type Conta } from './contas';
import { emailEstadoEncomenda, vigiarEnvio } from './emails';

/**
 * Encomenda criada no backoffice (pedidos que chegam por WhatsApp, Instagram, ao vivo…).
 * O cliente pode ser uma conta existente ou alguém sem conta. Os artigos vêm do catálogo
 * ou são "artigos novos" com uma foto carregada na hora (guardada em Storage → encomendas/).
 */

export interface NovaEncomendaCtx {
  app: HTMLElement;
  products: () => Product[];
  patches: () => Patch[];
  orders: () => Order[];
  /** Depois de gravar: abre a lista de encomendas a mostrar esta. */
  aposGravar: (codigo: string) => void;
}

export const ORIGENS = ['WhatsApp', 'Instagram', 'Facebook', 'Telefone', 'Presencial', 'Outro'] as const;

interface ItemRascunho extends OrderItem {
  /** Foto carregada para um artigo que não está no catálogo (enviada ao gravar). */
  ficheiro?: File;
  previa?: string;
}

interface Rascunho {
  uid: string; // conta escolhida ('' = cliente sem conta)
  customer: Customer;
  email: string;
  origem: string;
  notes: string;
  status: OrderStatus;
  enviarEmail: boolean;
  items: ItemRascunho[];
}

const vazio = (): Rascunho => ({
  uid: '',
  customer: { name: '', phone: '', address: '', postalCode: '', city: '' },
  email: '',
  origem: 'WhatsApp',
  notes: '',
  status: 'pendente',
  enviarEmail: false,
  items: [],
});

// o rascunho sobrevive a sair e voltar a esta página (até gravar ou limpar)
let r: Rascunho = vazio();
let separador: 'catalogo' | 'novo' = 'catalogo';
let pesquisa = '';
let escolhido: Product | null = null;
let contas: readonly Conta[] = [];
let aGravar = false;
/** Encomenda já existente a que se estão a juntar artigos ("reabrir"); null = encomenda nova. */
let alvo: Order | null = null;

/** Estado sugerido depois de juntar artigos: se já tinha ido toda ao fornecedor, volta a "Paga" (entra na fila). */
function estadoAoReabrir(o: Order): OrderStatus {
  if (o.status === 'encomendada') return 'paga';
  if (o.status === 'enviada' || o.status === 'entregue' || o.status === 'cancelada') return 'pendente';
  return o.status;
}

const norm = (t: string): string => t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const TODOS_TAMANHOS = [...SIZES_ADULT, ...SIZES_KIDS];

export function renderNovaEncomenda(ctx: NovaEncomendaCtx, reabrirId = ''): void {
  const { app } = ctx;
  if (reabrirId) {
    const o = ctx.orders().find((x) => x.id === reabrirId);
    if (!o) {
      app.innerHTML = `<p class="empty">Encomenda não encontrada (ainda a carregar?). <a href="#/encomendas">Voltar às encomendas</a></p>`;
      return;
    }
    if (alvo?.id !== o.id) {
      limparRascunho();
      r.status = estadoAoReabrir(o);
      r.notes = o.notes;
      r.enviarEmail = !!o.email;
    }
    alvo = o;
  } else if (alvo) {
    limparRascunho();
    alvo = null;
  }
  const a = alvo;
  app.innerHTML = `
    <section class="nova-enc">
      <div class="toolbar">
        <h1>${a ? `Adicionar artigos à encomenda #${orderCode(a.id)}` : 'Nova encomenda'}</h1>
        <a class="btn ghost small" href="#/encomendas">Voltar às encomendas</a>
      </div>
      <p class="muted">${
        a
          ? 'Os artigos novos juntam-se aos que a encomenda já tem e entram na fila do fornecedor. Os que já lá estão não mudam (para os corrigir, usa "Editar" no cartão da encomenda).'
          : 'Para pedidos que chegam por mensagem ou ao vivo. Fica junto com as encomendas da loja: fila do fornecedor, preço, estados e confirmação funcionam igual.'
      }</p>

      <div class="ne-grid">
        <div class="ne-col">
          ${a ? clienteFixoHtml(a) : `<div class="card ne-bloco">
            <h2>Cliente</h2>
            <label>Procurar conta existente
              <input id="neConta" type="search" placeholder="Nome, email ou telefone…" autocomplete="off">
            </label>
            <div id="neContas" class="ne-contas"></div>
            <div id="neContaSel"></div>
            <div class="ne-campos">
              <label>Nome *<input name="name" value="${esc(r.customer.name)}" required autocomplete="off"></label>
              <label>Telefone<input name="phone" value="${esc(r.customer.phone)}" inputmode="tel" autocomplete="off"></label>
              <label class="largo">Email<input name="email" type="email" value="${esc(r.email)}" autocomplete="off" placeholder="Opcional: para receber os emails dos estados"></label>
              <label class="largo">Morada<input name="address" value="${esc(r.customer.address)}" autocomplete="off"></label>
              <label>Código postal<input name="postalCode" value="${esc(r.customer.postalCode)}" autocomplete="off"></label>
              <label>Localidade<input name="city" value="${esc(r.customer.city)}" autocomplete="off"></label>
            </div>
          </div>`}

          <div class="card ne-bloco">
            <h2>Pedido</h2>
            ${a ? '' : `<div class="ne-origens">
              <span class="muted small">Chegou por</span>
              ${ORIGENS.map((o) => `<button type="button" class="chip ${r.origem === o ? 'on' : ''}" data-origem="${o}">${o}</button>`).join('')}
            </div>`}
            <div class="ne-campos">
              <label>${a ? `Estado depois de gravar <span class="muted small">(agora: ${STATUS_LABELS[a.status]})</span>` : 'Estado inicial'}
                <select name="status">${STATUSES.map((s) => `<option value="${s}" ${s === r.status ? 'selected' : ''}>${STATUS_LABELS[s]}</option>`).join('')}</select>
              </label>
              <label class="largo">Notas da encomenda<textarea name="notes" rows="2" placeholder="Ex.: entregar no treino de quinta">${esc(r.notes)}</textarea></label>
            </div>
            <label class="check"><input type="checkbox" name="enviarEmail" ${r.enviarEmail ? 'checked' : ''} ${a && !a.email ? 'disabled' : ''}> ${
              a ? `Avisar o cliente por email que a encomenda foi atualizada${a.email ? '' : ' (sem email)'}` : 'Enviar ao cliente o email "Recebemos a tua encomenda"'
            }</label>
            ${a && temPreco(a) ? `<p class="muted small">A encomenda já tem preço (${fmtEur(a.total!)}). Os artigos novos entram com o preço base e o total é atualizado; podes acertar depois na calculadora.</p>` : ''}
          </div>
        </div>

        <div class="ne-col">
          ${
            a
              ? `<div class="card ne-bloco ne-existentes">
            <h2>Já na encomenda <span class="count">${a.items.reduce((n, i) => n + i.qty, 0)}</span></h2>
            ${a.items
              .map(
                (i) => `<div class="ne-exist">${i.imageUrl ? `<img src="${esc(i.imageUrl)}" alt="">` : '<span class="ph"></span>'}
                  <span><b>${esc(i.title)}</b><span class="muted small">${esc(itemMessage(i).replace(/\n/g, ' · '))}</span></span>
                  ${i.supplierSent ? '<span class="tag ok">Enviado ao fornecedor</span>' : ''}</div>`,
              )
              .join('')}
          </div>`
              : ''
          }
          <div class="card ne-bloco">
            <h2>${a ? 'Artigos a juntar' : 'Artigos'} <span class="count" id="neN"></span></h2>
            <div id="neItens"></div>
          </div>

          <div class="card ne-bloco">
            <h2>Adicionar artigo</h2>
            <div class="ne-tabs">
              <button type="button" class="chip ${separador === 'catalogo' ? 'on' : ''}" data-tab="catalogo">Do catálogo</button>
              <button type="button" class="chip ${separador === 'novo' ? 'on' : ''}" data-tab="novo">Artigo que não está no catálogo</button>
            </div>
            <div id="neAdd"></div>
          </div>
        </div>
      </div>

      <div class="ne-barra">
        <span id="neResumo" class="muted"></span>
        <span class="sp"></span>
        <button type="button" class="btn ghost" id="neLimpar">${a ? 'Cancelar' : 'Limpar'}</button>
        <button type="button" class="btn primary" id="neGravar">${a ? 'Juntar artigos à encomenda' : 'Criar encomenda'}</button>
      </div>
    </section>`;

  if (!a) ligarCliente(ctx);
  ligarPedido();
  desenharItens();
  desenharAdicionar(ctx);
  app.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((b) =>
    b.addEventListener('click', () => {
      separador = b.dataset.tab as typeof separador;
      app.querySelectorAll('[data-tab]').forEach((x) => x.classList.toggle('on', x === b));
      desenharAdicionar(ctx);
    }),
  );
  app.querySelector('#neLimpar')!.addEventListener('click', () => {
    if (a) {
      if (r.items.length && !confirm('Descartar os artigos que ias juntar?')) return;
      limparRascunho();
      alvo = null;
      location.hash = '#/encomendas';
      return;
    }
    if ((r.items.length || r.customer.name) && !confirm('Limpar esta encomenda (cliente e artigos)?')) return;
    limparRascunho();
    renderNovaEncomenda(ctx);
  });
  app.querySelector<HTMLButtonElement>('#neGravar')!.addEventListener('click', (e) => void gravar(ctx, e.currentTarget as HTMLButtonElement));

  // contas para o "procurar conta" (lidas uma vez)
  obterContas()
    .then((c) => {
      contas = c;
      desenharContaSel();
    })
    .catch(() => undefined);
}

function limparRascunho(): void {
  r.items.forEach((i) => i.previa && URL.revokeObjectURL(i.previa));
  r = vazio();
  escolhido = null;
  pesquisa = '';
}

function clienteFixoHtml(o: Order): string {
  const c = o.customer;
  const morada = [c.address, [c.postalCode, c.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return `<div class="card ne-bloco">
    <h2>Cliente</h2>
    <div class="ne-cliente-fixo">
      <b>${esc(c.name || '(sem nome)')}</b>
      <span class="muted small">${esc([c.phone, o.email].filter(Boolean).join(' · ') || 'sem contactos')}</span>
      ${morada ? `<span class="muted small">${esc(morada)}</span>` : ''}
      <span class="muted small">Encomenda de ${fmtDate(o.createdAt)}${o.origem ? ` · ${esc(o.origem)}` : ' · loja'} · ${STATUS_LABELS[o.status]}</span>
    </div>
  </div>`;
}

/* ---------- cliente ---------- */

function ligarCliente(ctx: NovaEncomendaCtx): void {
  const { app } = ctx;
  const box = app.querySelector<HTMLElement>('#neContas')!;
  const q = app.querySelector<HTMLInputElement>('#neConta')!;
  q.addEventListener('input', () => {
    const t = norm(q.value.trim());
    if (!t) {
      box.innerHTML = '';
      return;
    }
    const res = contas.filter((c) => norm(`${c.name} ${c.email} ${c.phone}`).includes(t)).slice(0, 6);
    box.innerHTML = res.length
      ? res
          .map(
            (c) => `<button type="button" class="ne-conta" data-uid="${c.uid}"><b>${esc(c.name || '(sem nome)')}</b>
              <span class="muted small">${esc([c.email, c.phone].filter(Boolean).join(' · '))}</span></button>`,
          )
          .join('')
      : `<p class="muted small">${contas.length ? 'Nenhuma conta encontrada. Preenche os dados abaixo (cliente sem conta).' : 'A carregar contas…'}</p>`;
  });
  box.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-uid]');
    const c = contas.find((x) => x.uid === b?.dataset.uid);
    if (!c) return;
    r.uid = c.uid;
    r.email = c.email;
    r.customer = { name: c.name, phone: c.phone, address: c.address, postalCode: c.postalCode, city: c.city };
    if (c.email) r.enviarEmail = true;
    q.value = '';
    box.innerHTML = '';
    renderNovaEncomenda(ctx);
  });

  // campos do cliente → rascunho
  app.querySelectorAll<HTMLInputElement>('.ne-col:first-child .ne-campos input').forEach((el) =>
    el.addEventListener('input', () => {
      if (el.name === 'email') r.email = el.value.trim();
      else (r.customer as unknown as Record<string, string>)[el.name] = el.value;
      atualizarResumo();
    }),
  );
  app.querySelector('#neContaSel')!.addEventListener('click', (e) => {
    if (!(e.target as HTMLElement).closest('[data-desligar]')) return;
    r.uid = '';
    desenharContaSel();
  });
}

function desenharContaSel(): void {
  const el = document.querySelector('#neContaSel');
  if (!el) return;
  const c = contas.find((x) => x.uid === r.uid);
  el.innerHTML = r.uid
    ? `<div class="ne-ligada">Ligada à conta <b>${esc(c?.name || c?.email || r.uid)}</b>: o cliente vê esta encomenda na loja.
        <button type="button" class="btn link small" data-desligar>Desligar</button></div>`
    : '';
}

/* ---------- pedido ---------- */

function ligarPedido(): void {
  const app = document.querySelector('.nova-enc')!;
  app.querySelectorAll<HTMLButtonElement>('[data-origem]').forEach((b) =>
    b.addEventListener('click', () => {
      r.origem = b.dataset.origem!;
      app.querySelectorAll('[data-origem]').forEach((x) => x.classList.toggle('on', x === b));
    }),
  );
  app.querySelector<HTMLSelectElement>('select[name="status"]')!.addEventListener('change', (e) => {
    r.status = (e.target as HTMLSelectElement).value as OrderStatus;
  });
  app.querySelector<HTMLTextAreaElement>('textarea[name="notes"]')!.addEventListener('input', (e) => {
    r.notes = (e.target as HTMLTextAreaElement).value;
  });
  app.querySelector<HTMLInputElement>('input[name="enviarEmail"]')!.addEventListener('change', (e) => {
    r.enviarEmail = (e.target as HTMLInputElement).checked;
  });
}

/* ---------- artigos ---------- */

function desenharItens(): void {
  const box = document.querySelector('#neItens');
  if (!box) return;
  box.innerHTML = r.items.length
    ? r.items
        .map(
          (i, k) => `
        <div class="oitem">
          ${i.previa || i.imageUrl ? `<img src="${esc(i.previa || i.imageUrl)}" alt="">` : '<div class="ph"></div>'}
          <div class="grow">
            <div class="oitem-title"><b>${esc(i.title)}</b>${i.productId ? '' : ' <span class="tag">Fora do catálogo</span>'}</div>
            <pre class="msg">${esc(itemMessage(i))}</pre>
            ${i.notes ? `<p class="muted small">Obs.: ${esc(i.notes)}</p>` : ''}
          </div>
          <button type="button" class="btn ghost small" data-remover="${k}">Remover</button>
        </div>`,
        )
        .join('')
    : '<p class="muted">Ainda sem artigos. Adiciona do catálogo ou carrega a foto de um artigo novo.</p>';
  box.querySelectorAll<HTMLButtonElement>('[data-remover]').forEach((b) =>
    b.addEventListener('click', () => {
      const [x] = r.items.splice(Number(b.dataset.remover), 1);
      if (x?.previa) URL.revokeObjectURL(x.previa);
      desenharItens();
    }),
  );
  const n = document.querySelector('#neN');
  if (n) n.textContent = r.items.length ? String(r.items.reduce((s, i) => s + i.qty, 0)) : '';
  atualizarResumo();
}

function atualizarResumo(): void {
  const el = document.querySelector('#neResumo');
  if (!el) return;
  const n = r.items.reduce((s, i) => s + i.qty, 0);
  el.textContent = alvo
    ? `#${orderCode(alvo.id)} · ${alvo.customer.name} · +${n} ${n === 1 ? 'artigo' : 'artigos'}`
    : `${r.customer.name.trim() || 'Sem cliente'} · ${n} ${n === 1 ? 'artigo' : 'artigos'}`;
}

/** Campos comuns de personalização (tamanho, nome, número, patches, quantidade, obs.). */
function camposItem(tamanhos: string[], patches: Patch[], livre: boolean): string {
  return `
    <div class="ne-campos">
      <label>Tamanho *
        ${
          livre
            ? `<input name="size" list="neTamanhos" required autocomplete="off" placeholder="Ex.: L ou 22"><datalist id="neTamanhos">${TODOS_TAMANHOS.map((t) => `<option value="${t}">`).join('')}</datalist>`
            : `<select name="size" required><option value="">Escolher…</option>${tamanhos.map((t) => `<option>${esc(t)}</option>`).join('')}</select>`
        }
      </label>
      <label>Nome<input name="name" maxlength="15" class="upper" autocomplete="off"></label>
      <label>Número<input name="number" maxlength="2" inputmode="numeric" autocomplete="off"></label>
      <label>Qtd.<input name="qty" type="number" min="1" max="20" value="1"></label>
      ${
        patches.length
          ? `<div class="largo ne-patches"><span class="muted small">Patches</span>${patches
              .map((p) => `<label class="check"><input type="checkbox" name="patch" value="${esc(p.name)}"> ${esc(p.name)}</label>`)
              .join('')}</div>`
          : ''
      }
      <label class="largo">Observações<input name="notes" maxlength="300" autocomplete="off"></label>
    </div>`;
}

function lerItem(form: HTMLElement): Pick<OrderItem, 'size' | 'name' | 'number' | 'patches' | 'qty' | 'notes'> | null {
  const v = (n: string): string => form.querySelector<HTMLInputElement>(`[name="${n}"]`)?.value.trim() ?? '';
  const size = v('size').toUpperCase();
  if (!size) {
    toast('Escolhe o tamanho.', 'err');
    form.querySelector<HTMLElement>('[name="size"]')?.focus();
    return null;
  }
  return {
    size,
    name: v('name').toUpperCase(),
    number: v('number').replace(/\D/g, '').slice(0, 2),
    patches: [...form.querySelectorAll<HTMLInputElement>('input[name="patch"]:checked')].map((x) => x.value),
    qty: Math.min(20, Math.max(1, Number(v('qty')) || 1)),
    notes: v('notes'),
  };
}

function desenharAdicionar(ctx: NovaEncomendaCtx): void {
  const box = ctx.app.querySelector<HTMLElement>('#neAdd')!;
  const patchesAtivos = ctx.patches().filter((p) => p.active);

  if (separador === 'novo') {
    box.innerHTML = `
      <form class="ne-form" id="neNovo">
        <div class="ne-foto">
          <label class="ne-upload">
            <input type="file" name="foto" accept="image/*" hidden>
            <span class="ne-upload-img" id="neFotoPrev">Carregar foto</span>
          </label>
          <label class="grow">Artigo *<input name="title" required autocomplete="off" placeholder="Ex.: Camisola Benfica 2026/27 Principal"></label>
        </div>
        ${camposItem([], patchesAtivos, true)}
        <button class="btn primary small" type="submit">Adicionar à encomenda</button>
      </form>`;
    const form = box.querySelector<HTMLFormElement>('#neNovo')!;
    let ficheiro: File | null = null;
    let previa = '';
    form.querySelector<HTMLInputElement>('input[name="foto"]')!.addEventListener('change', (e) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (!f) return;
      if (previa) URL.revokeObjectURL(previa);
      ficheiro = f;
      previa = URL.createObjectURL(f);
      form.querySelector('#neFotoPrev')!.innerHTML = `<img src="${previa}" alt="">`;
    });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const title = form.querySelector<HTMLInputElement>('[name="title"]')!.value.trim();
      if (!title) return toast('Escreve o nome do artigo.', 'err');
      const it = lerItem(form);
      if (!it) return;
      r.items.push({ productId: '', title, imageUrl: '', supplierSent: false, ...it, ficheiro: ficheiro ?? undefined, previa: previa || undefined });
      if (!ficheiro) toast('Artigo adicionado sem foto. Podes carregar uma antes de criar a encomenda, se a tiveres.');
      ficheiro = null;
      previa = '';
      desenharItens();
      desenharAdicionar(ctx);
    });
    return;
  }

  // ---- do catálogo
  box.innerHTML = `
    <input id="neProcura" type="search" placeholder="Procurar no catálogo: clube, época, tipo…" value="${esc(pesquisa)}" autocomplete="off">
    <div id="neRes" class="ne-res"></div>
    <div id="neEscolhido"></div>`;
  const desenharRes = (): void => {
    const t = norm(pesquisa.trim()).split(/\s+/).filter(Boolean);
    const lista = ctx.products().filter((p) => {
      const txt = norm(`${p.title} ${p.categoryPath.join(' ')} ${p.sourceTitle}`);
      return t.every((x) => txt.includes(x));
    });
    const mostrar = lista.slice(0, t.length ? 24 : 12);
    box.querySelector('#neRes')!.innerHTML = mostrar.length
      ? mostrar
          .map(
            (p) => `<button type="button" class="ne-prod ${escolhido?.id === p.id ? 'on' : ''}" data-pid="${p.id}" title="${esc(p.title)}">
              ${p.thumb || p.images[0] ? `<img src="${esc(p.thumb || p.images[0]!)}" alt="" loading="lazy">` : '<span class="ph"></span>'}
              <span>${esc(p.title)}</span>${p.active ? '' : '<i>oculto</i>'}</button>`,
          )
          .join('') + (lista.length > mostrar.length ? `<p class="muted small ne-mais">Mais ${lista.length - mostrar.length}: escreve mais palavras para afinar.</p>` : '')
      : '<p class="muted small">Nada encontrado. Usa "Artigo que não está no catálogo".</p>';
  };
  const desenharEscolhido = (): void => {
    const el = box.querySelector('#neEscolhido')!;
    if (!escolhido) {
      el.innerHTML = '';
      return;
    }
    const p = escolhido;
    const tam = p.sizes.length ? p.sizes : TODOS_TAMANHOS;
    const pats = p.patchIds.length ? ctx.patches().filter((x) => p.patchIds.includes(x.id)) : patchesAtivos;
    el.innerHTML = `
      <form class="ne-form ne-sel" id="neCat">
        <div class="ne-foto">
          ${p.thumb || p.images[0] ? `<img class="ne-sel-img" src="${esc(p.thumb || p.images[0]!)}" alt="">` : ''}
          <b class="grow">${esc(p.title)}</b>
        </div>
        ${camposItem(tam, pats, false)}
        <button class="btn primary small" type="submit">Adicionar à encomenda</button>
      </form>`;
    const form = el.querySelector<HTMLFormElement>('#neCat')!;
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const it = lerItem(form);
      if (!it) return;
      r.items.push({ productId: p.id, title: p.title, imageUrl: p.images[0] ?? '', supplierSent: false, ...it });
      escolhido = null;
      desenharItens();
      desenharRes();
      desenharEscolhido();
      toast('Artigo adicionado.');
    });
    form.querySelector<HTMLElement>('[name="size"]')?.focus();
  };
  box.querySelector<HTMLInputElement>('#neProcura')!.addEventListener('input', (e) => {
    pesquisa = (e.target as HTMLInputElement).value;
    desenharRes();
  });
  box.querySelector('#neRes')!.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-pid]');
    if (!b) return;
    escolhido = ctx.products().find((p) => p.id === b.dataset.pid) ?? null;
    desenharRes();
    desenharEscolhido();
  });
  desenharRes();
  desenharEscolhido();
}

/* ---------- gravar ---------- */

async function enviarFotos(orderId: string, lista: ItemRascunho[], desde: number): Promise<OrderItem[]> {
  const out: OrderItem[] = [];
  for (const [k, i] of lista.entries()) {
    let imageUrl = i.imageUrl;
    if (i.ficheiro) imageUrl = await uploadImage(`encomendas/${orderId}/${desde + k + 1}-${Date.now()}.jpg`, i.ficheiro);
    const { ficheiro: _f, previa: _p, ...resto } = i;
    out.push({ ...resto, imageUrl });
  }
  return out;
}

/** Junta os artigos novos a uma encomenda que já existe. */
async function juntarArtigos(ctx: NovaEncomendaCtx, btn: HTMLButtonElement, base: Order): Promise<void> {
  if (!r.items.length) return toast('Adiciona pelo menos um artigo para juntar.', 'err');
  // versão mais recente da encomenda (pode ter mudado entretanto)
  const o = ctx.orders().find((x) => x.id === base.id) ?? base;
  aGravar = true;
  await ocupado(btn, async () => {
    try {
      let novos = await enviarFotos(o.id, r.items, o.items.length);
      const patch: Record<string, unknown> = { status: r.status, notes: r.notes.trim(), updatedAt: serverTimestamp() };
      let items = [...o.items, ...novos];
      let total: number | null = o.total;
      if (temPreco(o)) {
        // novos artigos com o preço base; o total acompanha
        novos = novos.map((i) => ({ ...i, price: precoSugerido(i, precosBase()) }));
        items = [...o.items, ...novos];
        total = calcularTotal(
          items.map((i) => (typeof i.price === 'number' ? i.price : precoSugerido(i, precosBase()))),
          items.map((i) => i.qty),
          o.extra,
        );
        patch.total = total;
      }
      patch.items = items;
      await updateDoc(doc(db, 'orders', o.id), patch);
      const n = novos.reduce((s, i) => s + i.qty, 0);
      toast(`Encomenda #${orderCode(o.id)}: +${n} ${n === 1 ? 'artigo' : 'artigos'}${total != null && temPreco(o) ? ` · total ${fmtEur(total)}` : ''}.`);
      if (r.enviarEmail && o.email) {
        const atual: Order = { ...o, items, status: r.status, notes: r.notes.trim(), total };
        emailEstadoEncomenda(atual, 'atualizada')
          .then((id) => vigiarEnvio(id, o.email, 'Email "encomenda atualizada"'))
          .catch(() => toast('Artigos juntados, mas não foi possível pedir o email ao cliente.', 'err'));
      }
      limparRascunho();
      alvo = null;
      ctx.aposGravar(orderCode(o.id));
    } catch (err) {
      console.error(err);
      toast('Não foi possível juntar os artigos. Tenta outra vez.', 'err');
    } finally {
      aGravar = false;
    }
  });
}

async function gravar(ctx: NovaEncomendaCtx, btn: HTMLButtonElement): Promise<void> {
  if (aGravar) return;
  if (alvo) return juntarArtigos(ctx, btn, alvo);
  if (!r.customer.name.trim()) {
    toast('Indica o nome do cliente.', 'err');
    ctx.app.querySelector<HTMLInputElement>('input[name="name"]')?.focus();
    return;
  }
  if (!r.items.length) return toast('Adiciona pelo menos um artigo.', 'err');
  if (r.email && !/^\S+@\S+\.\S+$/.test(r.email)) return toast('O email do cliente não parece válido.', 'err');
  aGravar = true;
  await ocupado(btn, async () => {
    try {
      const ref = doc(collection(db, 'orders'));
      // fotos dos artigos fora do catálogo
      const items = await enviarFotos(ref.id, r.items, 0);
      const customer: Customer = {
        name: r.customer.name.trim(),
        phone: r.customer.phone.trim(),
        address: r.customer.address.trim(),
        postalCode: r.customer.postalCode.trim(),
        city: r.customer.city.trim(),
      };
      await setDoc(ref, {
        uid: r.uid,
        email: r.email,
        customer,
        items,
        notes: r.notes.trim(),
        status: r.status,
        origem: r.origem,
        criadaPor: auth.currentUser?.email ?? '',
        createdAt: serverTimestamp(),
      });
      const codigo = orderCode(ref.id);
      toast(`Encomenda #${codigo} criada.`);
      if (r.enviarEmail && r.email) {
        const o: Order = { id: ref.id, uid: r.uid, email: r.email, customer, items, notes: r.notes.trim(), status: r.status, createdAt: null, extra: 0, total: null, origem: r.origem };
        emailEstadoEncomenda(o, 'recebida')
          .then((id) => vigiarEnvio(id, o.email, 'Email "encomenda recebida"'))
          .catch(() => toast('Encomenda criada, mas não foi possível pedir o email ao cliente.', 'err'));
      }
      limparRascunho();
      ctx.aposGravar(codigo);
    } catch (err) {
      console.error(err);
      toast('Não foi possível criar a encomenda. Tenta outra vez.', 'err');
    } finally {
      aGravar = false;
    }
  });
}

