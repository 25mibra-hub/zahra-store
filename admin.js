/* لوحة تحكم متجر زهرة — الطلبات والمنتجات */
(function () {
  'use strict';

  var S = {
    tab: 'orders',
    orders: [],
    showDeleted: false,
    showHiddenProducts: false,
    q: '',
    filter: 'all',
    catalog: [],
    source: '',
    edit: null,
    editKind: '',
    items: null,
    catIndex: 0
  };

  var STATUS = { new: 'جديد', confirmed: 'تم التواصل', shipped: 'تم الشحن', cancelled: 'ملغي' };
  var SRC = { store: 'المتجر', telegram: 'تليجرام', manual: 'يدوي' };

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(n) { return (Number(n) || 0).toLocaleString('en-US') + ' جنيه'; }
  function when(ts) {
    var d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    try {
      return d.toLocaleString('ar-EG-u-nu-latn', { timeZone: 'Africa/Cairo', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
    } catch (e) { return d.toISOString().slice(0, 16).replace('T', ' '); }
  }
  var toastTimer = null;
  function toast(msg) {
    var t = el('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2600);
  }

  function api(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || 'GET', credentials: 'same-origin', cache: 'no-store' };
    if (opts.body !== undefined) { init.headers = { 'Content-Type': 'application/json' }; init.body = JSON.stringify(opts.body); }
    return fetch(path, init).then(function (r) {
      if (r.status === 401) { showLogin(''); throw new Error('unauthorized'); }
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
        return j;
      });
    });
  }

  /* ---------------- login ---------------- */
  function showLogin(msg) {
    el('sheet').classList.remove('open');
    el('app').innerHTML =
      '<div class="login">' +
        '<h1>لوحة تحكم زهرة</h1>' +
        '<p>اكتب كلمة السر بتاعتك عشان تدخل.</p>' +
        '<label class="f" for="pw">كلمة السر</label>' +
        '<input type="password" id="pw" autocomplete="current-password">' +
        '<div class="err" id="pwErr">' + esc(msg || '') + '</div>' +
        '<button class="btn" id="pwGo" style="width:100%;margin-top:6px">دخول</button>' +
      '</div>';
    var go = function () {
      var v = el('pw').value;
      if (!v) { el('pwErr').textContent = 'اكتب كلمة السر'; return; }
      el('pwGo').disabled = true;
      el('pwGo').textContent = 'بيدخل...';
      api('/api/admin/login', { method: 'POST', body: { password: v } }).then(function () {
        boot();
      }).catch(function (e) {
        el('pwGo').disabled = false;
        el('pwGo').textContent = 'دخول';
        el('pwErr').textContent = (e.message === 'wrong password') ? 'كلمة السر غلط' : ('مشكلة: ' + e.message);
      });
    };
    el('pwGo').addEventListener('click', go);
    el('pw').addEventListener('keydown', function (e) { if (e.key === 'Enter') go(); });
    setTimeout(function () { try { el('pw').focus(); } catch (e) {} }, 60);
  }

  /* ---------------- shell ---------------- */
  function shell() {
    el('app').innerHTML =
      '<header class="top"><div class="top-in">' +
        '<div class="brand">زهرة</div>' +
        '<div class="tabs">' +
          '<button data-tab="orders">الطلبات</button>' +
          '<button data-tab="products">المنتجات</button>' +
        '</div>' +
        '<button class="ghost" id="logoutBtn">خروج</button>' +
      '</div></header>' +
      '<div class="wrap" id="view"></div>' +
      '<div class="footbar" id="foot"></div>';
    el('logoutBtn').addEventListener('click', function () {
      api('/api/admin/logout').catch(function () {}).then(function () { showLogin('اتخرجت'); });
    });
    var tabs = document.querySelectorAll('[data-tab]');
    for (var i = 0; i < tabs.length; i++) {
      (function (b) {
        b.addEventListener('click', function () {
          S.tab = b.getAttribute('data-tab');
          try { history.replaceState(null, '', S.tab === 'products' ? '#products' : '#orders'); } catch (e) {}
          paint();
        });
      })(tabs[i]);
    }
  }

  function paint() {
    var tabs = document.querySelectorAll('[data-tab]');
    for (var i = 0; i < tabs.length; i++) tabs[i].classList.toggle('on', tabs[i].getAttribute('data-tab') === S.tab);
    if (S.tab === 'orders') renderOrders(); else renderProducts();
  }

  /* ---------------- orders ---------------- */
  function orderItemsText(items) {
    if (!Array.isArray(items)) return '';
    return items.map(function (it) {
      if (typeof it === 'string') return it;
      if (!it) return '';
      var q = Number(it.qty) || 1, p = Number(it.price) || 0;
      return it.name + ' × ' + q + (p ? ' — ' + (p * q) + ' جنيه' : '');
    }).filter(Boolean).join('\n');
  }

  function visibleOrders() {
    var q = S.q.trim();
    return S.orders.filter(function (o) {
      if (!S.showDeleted && o.deleted_at) return false;
      if (S.filter !== 'all' && (o.status || 'new') !== S.filter) return false;
      if (!q) return true;
      var hay = [o.name, o.phone, o.phone2, o.ref, o.city, o.address].join(' ');
      return hay.indexOf(q) !== -1;
    });
  }

  function renderOrders() {
    var list = visibleOrders();
    var live = S.orders.filter(function (o) { return !o.deleted_at; });
    var sum = live.reduce(function (a, o) { return a + (Number(o.total) || 0); }, 0);
    var chips = [['all', 'الكل']].concat(Object.keys(STATUS).map(function (k) { return [k, STATUS[k]]; }));
    var html = '<div class="row" style="margin-top:12px">' +
      '<input type="text" id="q" placeholder="ابحث بالاسم أو الموبايل أو رقم الطلب" value="' + esc(S.q) + '" style="flex:1">' +
      '</div>';
    html += '<div class="filters">' + chips.map(function (c) {
      return '<button class="chip' + (S.filter === c[0] ? ' on' : '') + '" data-f="' + c[0] + '">' + c[1] + '</button>';
    }).join('') + '</div>';
    html += '<div class="row" style="margin:2px 2px 6px"><span style="color:#777;font-size:13px">' + live.length + ' طلب · ' + money(sum) + '</span>' +
      '<button class="ghost" id="tglDel" style="margin-right:auto">' + (S.showDeleted ? 'إخفاء المحذوفة' : 'عرض المحذوفة') + '</button></div>';
    html += list.length ? list.map(orderCard).join('') : '<div class="empty">مفيش طلبات هنا.</div>';
    el('view').innerHTML = html;
    el('foot').innerHTML = '<div class="wrap2"><button class="btn" id="newOrder">+ طلب جديد</button></div>';

    var qi = el('q');
    qi.addEventListener('input', function () {
      S.q = qi.value;
      var pos = qi.selectionStart;
      renderOrders();
      var n = el('q');
      n.focus();
      try { n.setSelectionRange(pos, pos); } catch (e) {}
    });
    var fs = document.querySelectorAll('[data-f]');
    for (var i = 0; i < fs.length; i++) {
      (function (b) { b.addEventListener('click', function () { S.filter = b.getAttribute('data-f'); renderOrders(); }); })(fs[i]);
    }
    el('tglDel').addEventListener('click', function () { S.showDeleted = !S.showDeleted; loadOrders(); });
    el('newOrder').addEventListener('click', function () { openOrderEditor(null); });
    var bs = el('view').querySelectorAll('[data-ord]');
    for (var j = 0; j < bs.length; j++) {
      (function (b) {
        b.addEventListener('click', function () {
          var k = b.getAttribute('data-ord');
          var o = null;
          for (var m = 0; m < S.orders.length; m++) if (S.orders[m]._key === k) o = S.orders[m];
          if (!o) return;
          if (b.getAttribute('data-act') === 'edit') openOrderEditor(o); else toggleOrderDeleted(o);
        });
      })(bs[j]);
    }
  }

  function orderCard(o) {
    var st = o.status || 'new';
    var deleted = !!o.deleted_at;
    var srcBadge = (o.source && o.source !== 'store') ? '<span class="badge b-manual">' + esc(SRC[o.source] || o.source) + '</span>' : '';
    return '<div class="card" style="' + (deleted ? 'opacity:.55' : '') + '">' +
      '<div class="ord-top"><span class="ref">#' + esc(o.ref || '') + '</span>' +
        '<span class="badge b-' + esc(st) + '">' + esc(STATUS[st] || st) + '</span>' + srcBadge +
        '<span style="margin-right:auto">' + esc(when(o.ts)) + '</span></div>' +
      '<div class="ord-name">' + esc(o.name) + '</div>' +
      '<div class="ord-line">📱 <a href="tel:' + esc(o.phone) + '">' + esc(o.phone) + '</a>' +
        (o.phone2 ? ' · <a href="tel:' + esc(o.phone2) + '">' + esc(o.phone2) + '</a>' : '') + '</div>' +
      ((o.city || o.address) ? '<div class="ord-line">📍 ' + esc([o.city, o.address].filter(Boolean).join(' — ')) + '</div>' : '') +
      (o.notes ? '<div class="ord-line" style="color:#777">📝 ' + esc(o.notes) + '</div>' : '') +
      '<div class="ord-items">' + esc(orderItemsText(o.items)) + '</div>' +
      '<div class="ord-foot"><span class="total">' + money(o.total) + '</span>' +
        '<button class="btn sec sm" data-ord="' + esc(o._key) + '" data-act="edit">تعديل</button>' +
        '<button class="btn ' + (deleted ? 'sec' : 'danger') + ' sm" data-ord="' + esc(o._key) + '" data-act="del">' + (deleted ? 'رجّعه' : 'حذف') + '</button>' +
      '</div></div>';
  }

  function mergeOrder(o) {
    var found = false;
    for (var i = 0; i < S.orders.length; i++) if (S.orders[i]._key === o._key) { S.orders[i] = o; found = true; }
    if (!found) S.orders.push(o);
    S.orders.sort(function (a, b) { return String(b.ts || '').localeCompare(String(a.ts || '')); });
  }

  function toggleOrderDeleted(o) {
    var undo = !!o.deleted_at;
    if (!undo && !confirm('تحذف الطلب #' + (o.ref || '') + '؟ هيختفي من اللستة ومن شيت الطلبات، وتقدر ترجّعه في أي وقت.')) return;
    api('/api/admin/orders/delete', { method: 'POST', body: { key: o._key, undo: undo } })
      .then(function () {
        toast(undo ? 'الطلب رجع' : 'الطلب اتحذف');
        for (var i = 0; i < S.orders.length; i++) {
          if (S.orders[i]._key === o._key) {
            if (undo) delete S.orders[i].deleted_at; else S.orders[i].deleted_at = new Date().toISOString();
          }
        }
        paint();
      })
      .catch(function (e) { toast('مشكلة: ' + e.message); });
  }

  /* ---------------- order editor ---------------- */
  function openOrderEditor(o) {
    S.editKind = 'order';
    S.edit = o ? JSON.parse(JSON.stringify(o)) : { status: 'new', items: [], source: 'manual' };
    var items = S.edit.items || [];
    var allStrings = items.length > 0 && items.every(function (x) { return typeof x === 'string'; });
    S.items = allStrings ? { type: 'lines', lines: items.slice() } : {
      type: 'rows',
      rows: items.map(function (x) { return { name: x.name || '', qty: Number(x.qty) || 1, price: Number(x.price) || 0 }; })
    };
    renderSheet();
  }

  function sheetHeader(title) {
    return '<div class="sheet-top"><button class="btn sec sm" id="sheetClose">رجوع</button><h3>' + esc(title) + '</h3></div>';
  }

  function renderSheet() {
    var isNew = (S.editKind === 'order') ? !S.edit._key : !!S.productNew;
    var html = '';
    if (S.editKind === 'order') {
      var o = S.edit;
      html += sheetHeader(isNew ? 'طلب جديد' : ('طلب #' + (o.ref || '')));
      html += '<div class="card">' +
        '<label class="f">الاسم</label><input type="text" id="f_name" value="' + esc(o.name || '') + '">' +
        '<div class="two"><div><label class="f">الموبايل</label><input type="tel" id="f_phone" value="' + esc(o.phone || '') + '"></div>' +
        '<div><label class="f">موبايل تاني</label><input type="tel" id="f_phone2" value="' + esc(o.phone2 || '') + '"></div></div>' +
        '<label class="f">المحافظة / المدينة</label><input type="text" id="f_city" value="' + esc(o.city || '') + '">' +
        '<label class="f">العنوان</label><textarea id="f_address" style="min-height:70px">' + esc(o.address || '') + '</textarea>' +
        '<label class="f">ملاحظات</label><input type="text" id="f_notes" value="' + esc(o.notes || '') + '">' +
        '<label class="f">الحالة</label><select id="f_status">' + Object.keys(STATUS).map(function (k) {
          return '<option value="' + k + '"' + ((o.status || 'new') === k ? ' selected' : '') + '>' + STATUS[k] + '</option>';
        }).join('') + '</select>' +
        '</div>';
      html += '<h2 class="sec">المنتجات في الطلب</h2><div class="card" id="itemsBox">' + itemsEditorHtml() + '</div>';
      html += '<div class="card"><label class="f">الإجمالي (جنيه)</label><input type="number" id="f_total" value="' + (Number(o.total) || 0) + '">' +
        '<div style="font-size:12px;color:#777;margin-top:6px">الإجمالي اللي بيدفعه العميل، من غير الشحن.</div></div>';
      html += '<div class="row" style="margin:14px 0 30px"><button class="btn" id="saveOrder" style="flex:1">حفظ</button>' +
        (isNew ? '' : '<button class="btn danger" id="delOrder">حذف الطلب</button>') + '</div>';
    } else {
      var p = S.edit;
      html += sheetHeader(isNew ? 'منتج جديد' : 'تعديل منتج');
      html += '<div class="card">' +
        (p.photo ? '<img class="pimg" id="pimg" src="' + esc(p.photo) + '" alt="">' : '<img class="pimg" id="pimg" alt="" style="display:none">') +
        '<div class="row" style="justify-content:center"><button class="btn sec sm" id="pickPhoto">' + (p.photo ? 'تغيير الصورة' : 'اختار صورة') + '</button></div>' +
        '<label class="f">أو رابط الصورة</label><input type="text" id="p_photo" value="' + esc(p.photo || '') + '" placeholder="photos/s/p00.jpg">' +
        '</div>' +
        '<div class="card">' +
        '<label class="f">اسم المنتج</label><input type="text" id="p_name" value="' + esc(p.name || '') + '">' +
        '<div class="two"><div><label class="f">السعر (جنيه)</label><input type="number" id="p_price" value="' + (Number(p.price) || 0) + '"></div>' +
        '<div><label class="f">القسم</label><select id="p_cat">' + S.catalog.map(function (c, i) {
          return '<option value="' + i + '"' + (S.catIndex === i ? ' selected' : '') + '>' + esc(c.label) + '</option>';
        }).join('') + '</select></div></div>' +
        '<label class="f">سطر مختصر تحت الاسم (اختياري)</label><input type="text" id="p_detail" value="' + esc(p.detail || '') + '">' +
        '<label class="f">الوصف الكامل (اختياري)</label><textarea id="p_desc" style="min-height:160px">' + esc(p.desc || '') + '</textarea>' +
        '</div>' +
        '<div class="row" style="margin:14px 0 30px"><button class="btn" id="saveProduct" style="flex:1">حفظ</button>' +
        (isNew ? '' : '<button class="btn sec" id="toggleProduct">' + (p.hidden ? 'إظهار في المتجر' : 'إخفاء من المتجر') + '</button>') + '</div>';
    }
    el('sheetIn').innerHTML = html;
    el('sheet').classList.add('open');
    el('sheet').scrollTop = 0;
    el('sheetClose').addEventListener('click', closeSheet);
    if (S.editKind === 'order') wireOrderSheet(isNew); else wireProductSheet(isNew);
  }

  function itemsEditorHtml() {
    if (S.items.type === 'lines') {
      return '<textarea id="itemsLines" style="min-height:110px">' + esc(S.items.lines.join('\n')) + '</textarea>' +
        '<div style="font-size:12px;color:#777;margin-top:6px">كل سطر منتج واحد، زي ما اتسجل من تليجرام.</div>';
    }
    return S.items.rows.map(function (r, i) {
      return '<div class="items-row">' +
        '<input type="text" data-ir="name" data-i="' + i + '" value="' + esc(r.name) + '" placeholder="المنتج">' +
        '<input type="number" data-ir="qty" data-i="' + i + '" value="' + (r.qty || 1) + '" min="1">' +
        '<input type="number" data-ir="price" data-i="' + i + '" value="' + (r.price || 0) + '">' +
        '<button class="btn danger sm" data-irm="' + i + '">×</button></div>';
    }).join('') +
    '<button class="btn sec sm" id="addItem" style="margin-top:6px">+ سطر</button>' +
    '<div style="font-size:12px;color:#777;margin-top:8px">اسم المنتج — الكمية — سعر القطعة.</div>';
  }

  function readItems() {
    if (S.items.type === 'lines') {
      var ta = el('itemsLines');
      if (ta) S.items.lines = ta.value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
      return S.items.lines;
    }
    var ins = el('sheetIn').querySelectorAll('[data-ir]');
    for (var i = 0; i < ins.length; i++) {
      var inp = ins[i];
      var idx = +inp.getAttribute('data-i'), f = inp.getAttribute('data-ir');
      if (!S.items.rows[idx]) continue;
      S.items.rows[idx][f] = (f === 'name') ? inp.value : (Number(inp.value) || 0);
    }
    return S.items.rows.filter(function (r) { return String(r.name || '').trim(); });
  }

  function wireOrderSheet(isNew) {
    var box = el('itemsBox');
    box.addEventListener('click', function (e) {
      var t = e.target;
      if (t.id === 'addItem') { readItems(); S.items.rows.push({ name: '', qty: 1, price: 0 }); box.innerHTML = itemsEditorHtml(); return; }
      var rm = t.getAttribute && t.getAttribute('data-irm');
      if (rm !== null && rm !== undefined && rm !== '') { readItems(); S.items.rows.splice(+rm, 1); box.innerHTML = itemsEditorHtml(); }
    });
    el('saveOrder').addEventListener('click', function () {
      var items = readItems();
      var body = {
        name: el('f_name').value, phone: el('f_phone').value, phone2: el('f_phone2').value,
        city: el('f_city').value, address: el('f_address').value, notes: el('f_notes').value,
        status: el('f_status').value, total: Number(el('f_total').value) || 0, items: items
      };
      if (!body.name.trim() || !body.phone.trim()) { toast('الاسم والموبايل مطلوبين'); return; }
      var btn = el('saveOrder'); btn.disabled = true; btn.textContent = 'بيحفظ...';
      var payload = isNew ? { order: body } : { key: S.edit._key, order: body };
      api('/api/admin/orders/save', { method: 'POST', body: payload })
        .then(function (j) {
          closeSheet(); toast('اتحفظ');
          // the storage list can lag a few seconds behind a write, so put the saved order in place
          if (j && j.order) mergeOrder(j.order); else loadOrders();
          paint();
        })
        .catch(function (e) { btn.disabled = false; btn.textContent = 'حفظ'; toast('مشكلة: ' + e.message); });
    });
    var d = el('delOrder');
    if (d) d.addEventListener('click', function () { closeSheet(); toggleOrderDeleted(S.edit); });
  }

  /* ---------------- products ---------------- */
  function renderProducts() {
    var showHidden = S.showHiddenProducts;
    var html = '<div class="row" style="margin-top:12px">' +
      '<button class="btn sm" id="addProduct">+ منتج جديد</button>' +
      '<button class="btn sec sm" id="addCat">+ قسم جديد</button>' +
      '<button class="ghost" id="tglHidden" style="margin-right:auto">' + (showHidden ? 'إخفاء المخفي' : 'عرض المخفي') + '</button>' +
      '</div>';
    if (S.wired === false) {
      html += '<div class="card" style="background:#fdeceb;border-color:#f0cfc9;color:#8d2f1f;font-size:13px">تنبيه: المتجر مش بياخد المنتجات المحفوظة من هنا دلوقتي. بلّغني قبل ما تعتمد على التعديلات.</div>';
    }
    if (S.source === 'built-in') {
      html += '<div class="card" style="background:#fffaf0;border-color:#f0e2c4;color:#7a5b1e;font-size:13px">المنتجات دي لسه من النسخة الأصلية اللي في صفحة المتجر. أول ما تحفظ أي تعديل هتقدر تتحكم في كل حاجة من هنا.</div>';
    }
    var count = 0;
    S.catalog.forEach(function (c, ci) {
      var items = c.items.map(function (it, i) { return { it: it, i: i }; }).filter(function (x) { return showHidden || !x.it.hidden; });
      if (!items.length) return;
      count += items.length;
      html += '<h2 class="sec">' + esc(c.label) + ' <span style="color:#aaa">(' + items.length + ')</span></h2><div class="card">';
      html += items.map(function (x) {
        var it = x.it;
        return '<div class="prod">' +
          (it.photo ? '<img src="' + esc(it.photo) + '" alt="" loading="lazy">' : '<img alt="">') +
          '<div class="pn"><b>' + esc(it.name) + '</b><span>' + money(it.price) + '</span>' + (it.hidden ? ' <span class="hid">مخفي</span>' : '') + '</div>' +
          '<button class="btn sec sm" data-p="' + ci + ':' + x.i + '">تعديل</button>' +
          '</div>';
      }).join('');
      html += '</div>';
    });
    if (!count) html += '<div class="empty">مفيش منتجات هنا.</div>';
    el('view').innerHTML = html;
    el('foot').innerHTML = '';
    el('addProduct').addEventListener('click', function () { openProductEditor(null, 0); });
    el('addCat').addEventListener('click', addCategory);
    el('tglHidden').addEventListener('click', function () { S.showHiddenProducts = !S.showHiddenProducts; renderProducts(); });
    var bs = el('view').querySelectorAll('[data-p]');
    for (var i = 0; i < bs.length; i++) {
      (function (b) {
        b.addEventListener('click', function () {
          var parts = b.getAttribute('data-p').split(':');
          var ci = +parts[0], ii = +parts[1];
          var it = S.catalog[ci] && S.catalog[ci].items[ii];
          if (it) openProductEditor(it, ci);
        });
      })(bs[i]);
    }
  }

  function openProductEditor(item, ci) {
    S.editKind = 'product';
    S.catIndex = ci || 0;
    S.productNew = !item;
    S.edit = item ? JSON.parse(JSON.stringify(item)) : { name: '', price: 0, photo: '', detail: '', desc: '', late: true };
    renderSheet();
  }

  function wireProductSheet(isNew) {
    el('pickPhoto').addEventListener('click', pickPhoto);
    el('p_photo').addEventListener('input', function () {
      var v = el('p_photo').value.trim();
      var im = el('pimg');
      if (v) { im.src = v; im.style.display = 'block'; } else { im.style.display = 'none'; }
    });
    el('saveProduct').addEventListener('click', function () {
      var name = el('p_name').value.trim();
      var price = Number(el('p_price').value) || 0;
      if (!name) { toast('اسم المنتج مطلوب'); return; }
      var ci = +el('p_cat').value;
      var it = {
        name: name, price: price,
        photo: el('p_photo').value.trim(),
        detail: el('p_detail').value.trim(),
        desc: el('p_desc').value.trim()
      };
      if (S.edit.late) it.late = true;
      if (S.edit.hidden) it.hidden = true;
      if (S.edit.sort) it.sort = S.edit.sort;
      if (isNew) {
        if (!S.catalog[ci]) S.catalog[ci] = { label: 'قسم', items: [] };
        S.catalog[ci].items.push(it);
      } else {
        var c = S.catalog[S.catIndex];
        var idx = -1;
        for (var i = 0; i < c.items.length; i++) if (c.items[i].name === S.edit.name) { idx = i; break; }
        if (idx < 0) { toast('مش لاقي المنتج، حدّث الصفحة'); return; }
        if (ci !== S.catIndex) {
          c.items.splice(idx, 1);
          if (!S.catalog[ci]) S.catalog[ci] = { label: 'قسم', items: [] };
          S.catalog[ci].items.push(it);
        } else {
          c.items[idx] = it;
        }
      }
      saveCatalog('اتحفظ');
    });
    var t = el('toggleProduct');
    if (t) t.addEventListener('click', function () {
      var c = S.catalog[S.catIndex];
      var nowHidden = false;
      for (var i = 0; i < c.items.length; i++) {
        if (c.items[i].name === S.edit.name) {
          if (c.items[i].hidden) { delete c.items[i].hidden; nowHidden = false; }
          else { c.items[i].hidden = true; nowHidden = true; }
          break;
        }
      }
      saveCatalog(nowHidden ? 'اتشال من المتجر' : 'رجع للمتجر');
    });
  }

  function pickPhoto() {
    var inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/*';
    inp.onchange = function () {
      var f = inp.files && inp.files[0];
      if (!f) return;
      if (f.size > 12 * 1024 * 1024) { toast('الصورة كبيرة أوي'); return; }
      var fr = new FileReader();
      fr.onload = function () {
        var img = new Image();
        img.onload = function () {
          var max = 1100, w = img.width, h = img.height;
          if (w > max || h > max) { var r = Math.min(max / w, max / h); w = Math.round(w * r); h = Math.round(h * r); }
          var cv = document.createElement('canvas');
          cv.width = w; cv.height = h;
          cv.getContext('2d').drawImage(img, 0, 0, w, h);
          cv.toBlob(function (blob) {
            if (!blob) { toast('مش قادر أجهز الصورة'); return; }
            toast('بنرفع الصورة...');
            fetch('/api/admin/media', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'image/jpeg' }, body: blob })
              .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j; }); })
              .then(function (j) {
                S.edit.photo = j.url;
                el('p_photo').value = j.url;
                var im = el('pimg');
                im.src = j.url; im.style.display = 'block';
                toast('الصورة اترفعت، اضغط حفظ');
              })
              .catch(function (e) { toast('مشكلة في رفع الصورة: ' + e.message); });
          }, 'image/jpeg', 0.82);
        };
        img.onerror = function () { toast('مش قادر أقرا الصورة'); };
        img.src = fr.result;
      };
      fr.readAsDataURL(f);
    };
    inp.click();
  }

  function addCategory() {
    var name = prompt('اسم القسم الجديد؟');
    if (!name || !name.trim()) return;
    S.catalog.push({ label: name.trim(), items: [] });
    saveCatalog('اتضاف القسم');
  }

  function saveCatalog(msg) {
    api('/api/admin/catalog', { method: 'POST', body: { catalog: S.catalog } })
      .then(function (j) {
        S.catalog = j.catalog;
        S.source = 'saved';
        closeSheet();
        toast(msg || 'اتحفظ');
        renderProducts();
      })
      .catch(function (e) { toast('مشكلة: ' + e.message); });
  }

  function closeSheet() {
    el('sheet').classList.remove('open');
    el('sheetIn').innerHTML = '';
  }

  /* ---------------- boot ---------------- */
  function loadOrders() {
    return api('/api/admin/orders' + (S.showDeleted ? '?deleted=1' : ''))
      .then(function (j) { S.orders = j.orders || []; paint(); })
      .catch(function (e) { if (e.message !== 'unauthorized') toast('مشكلة في تحميل الطلبات'); });
  }

  function loadCatalog() {
    return api('/api/admin/catalog')
      .then(function (j) { S.catalog = j.catalog || []; S.source = j.source; S.wired = j.wired !== false; paint(); })
      .catch(function (e) { if (e.message !== 'unauthorized') toast('مشكلة في تحميل المنتجات'); });
  }

  function boot() {
    S.tab = (location.hash === '#products') ? 'products' : 'orders';
    shell();
    Promise.all([loadOrders(), loadCatalog()]).then(function () { paint(); });
  }

  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeSheet(); });
  el('ov').addEventListener('click', closeSheet);

  api('/api/admin/me').then(function () { boot(); }).catch(function (e) {
    if (e.message === 'unauthorized') showLogin(''); else showLogin('مش قادر أوصل للسيرفر');
  });
})();
