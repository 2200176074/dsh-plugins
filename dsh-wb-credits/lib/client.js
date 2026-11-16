// Web 半侧：把积分读数画进输入行（conversation.input.left），由 App 的 island 座位内嵌。
// 只读、无弹层——岛的可视区域只有一行高，弹层会被裁掉，明细放在原生面板里。
window.__ModuleLoader__.load({
  id: 'local-wb-credits',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    const react = require('react');
    const jsx = require('react/jsx-runtime');

    const CREDITS_PATH = '/plugins/local-wb-credits/credits';
    // 服务端自己有 3 分钟缓存，这里 60 秒问一次几乎不花成本，
    // 但签到后面板一变，输入行最多一分钟就跟上，不用等 5 分钟。
    const REFRESH_MS = 60_000;

    const grouped = (value) => String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

    const CSS = `
      .lwc-pill { display:inline-flex; align-items:center; gap:6px; height:26px; padding:0 10px;
        border-radius:13px; border:1px solid rgba(127,127,127,.28); background:rgba(127,127,127,.08);
        font-size:12px; line-height:1; color:inherit; cursor:pointer; user-select:none;
        white-space:nowrap; font-variant-numeric:tabular-nums; }
      .lwc-pill:hover { background:rgba(127,127,127,.16) }
      .lwc-pill:active { opacity:.7 }
      .lwc-dot { width:6px; height:6px; border-radius:50%; background:#0f9b6c }
      .lwc-dot.warn { background:#d98900 }
      .lwc-dot.bad { background:#c23b3b }
    `;

    const state = { at: 0, doc: null, inflight: null };

    /** 服务端读数的时间戳比手上新，就换掉——这样别处签到/刷新能立刻反映过来。 */
    function adopt(next) {
      if (!next || typeof next !== 'object') return state.doc;
      const fresh = typeof next.at === 'number' ? next.at : 0;
      const held = state.doc && typeof state.doc.at === 'number' ? state.doc.at : 0;
      if (!state.doc || fresh >= held) state.doc = next;
      return state.doc;
    }

    async function load(force) {
      if (!force && state.doc && Date.now() - state.at < REFRESH_MS) return state.doc;
      if (state.inflight) return state.inflight;
      state.inflight = (async () => {
        try {
          const response = await fetch(CREDITS_PATH, { headers: { accept: 'application/json' }, credentials: 'same-origin' });
          const doc = await response.json();
          adopt(doc && typeof doc === 'object' ? doc : { status: 'error', reason: `HTTP ${response.status}` });
        } catch (error) {
          if (!state.doc) state.doc = { status: 'error', reason: '网络不通' };
        } finally {
          state.at = Date.now();
          state.inflight = null;
        }
        return state.doc;
      })();
      return state.inflight;
    }

    function CreditsPill() {
      const [doc, setDoc] = react.useState(state.doc);
      react.useEffect(() => {
        let live = true;
        const tick = () => load(false).then((next) => { if (live) setDoc(next); });
        tick();
        const timer = setInterval(tick, REFRESH_MS);
        // 从后台回到前台立刻重读一次：手机切走再回来时最容易被看到的就是旧数。
        const onVisible = () => { if (document.visibilityState === 'visible') tick(); };
        document.addEventListener('visibilitychange', onVisible);
        return () => {
          live = false;
          clearInterval(timer);
          document.removeEventListener('visibilitychange', onVisible);
        };
      }, []);

      const ok = doc && doc.status === 'ok';
      const text = ok
        ? `积分 ${grouped(doc.total)}`
        : doc && doc.status === 'signed-out'
          ? '积分 未登录'
          : '积分 —';
      const tone = ok ? '' : doc && doc.status === 'signed-out' ? 'warn' : 'bad';

      return jsx.jsx('div', {
        className: 'lwc-pill',
        role: 'button',
        title: ok ? `WorkBuddy · ${doc.count} 个积分包，点一下重新读取` : 'WorkBuddy 积分',
        onClick: () => load(true).then(setDoc),
        children: [
          jsx.jsx('i', { key: 'd', className: `lwc-dot ${tone}` }),
          jsx.jsx('span', { key: 't', children: text }),
        ],
      });
    }

    if (typeof document !== 'undefined' && !document.querySelector('style[data-plugin-css="local-wb-credits"]')) {
      const tag = document.createElement('style');
      tag.dataset.plugin = 'local-wb-credits';
      tag.dataset.pluginCss = 'local-wb-credits';
      tag.textContent = CSS;
      document.head.appendChild(tag);
    }

    const name = 'local-wb-credits';
    const inject = ['slots'];

    function apply(ctx) {
      try {
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'local-wb-credits-pill',
          order: 5,
        }, CreditsPill));
      } catch (error) {
        console.error('[local-wb-credits] composer credits slot failed to register:', error);
      }
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.name = name;
    return module.exports;
  },
});
