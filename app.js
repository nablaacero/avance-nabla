/* Avance NABLA - extensión del visor 3D de Trimble Connect */
(function () {
  "use strict";
  var C = window.CONFIG, L = window.Logica;
  var API = null;
  var tornillos = [];         // pernos / tuercas / arandelas del modelo
  var indice = null;          // { marca: [ {modelId, id} ] }  (una entrada por pieza física / ensamble)
  var filas = null;           // avance leído
  var ultimo = null;          // resultado del último coloreado
  var temporizador = null, ultimoArchivo = "", fechaAvance = null;
  var tokTC = null, esperaTok = null, baseTC = null, todosIds = [];
  var datosEnv = null, envSel = null, envSelUltimo = true;   // envíos leídos y envío resaltado
  var COLOR_ENV_SEL = "#E8622C";
  var $ = function (id) { return document.getElementById(id); };

  function estado(txt, error) {
    var e = $("estado"); if (!e) return; e.textContent = txt || ""; e.className = error ? "error" : "";
  }
  function ocupado(si) { if (!$("btnColorear")) return; $("btnColorear").disabled = si; $("btnReset").disabled = si; }

  // ------------------------------------------------------------ conexión con Trimble Connect
  async function conectar() {
    try {
      API = await TrimbleConnectWorkspace.connect(window.parent, function (evento, datos) {
        if (evento === "viewer.onModelStateChanged" || evento === "viewer.onModelReset") indice = null;
        if (evento === "extension.accessToken") {
          var t = datos && datos.data !== undefined ? datos.data : datos;
          if (t && t !== "pending" && t !== "denied") { tokTC = t; if (esperaTok) { esperaTok(t); esperaTok = null; } }
        }
      }, 30000);
      try {
        var p = await API.project.getProject();
        var m = (p && p.name || "").match(new RegExp(C.patronProyecto));
        var guardado = leerLocal("proyecto:" + (p && p.id));
        $("proyecto").value = guardado || (m ? m[1] : "");
        $("proyecto").dataset.pid = p && p.id || "";
        var ord = leerLocal("orden:" + (p && p.id));
        if (ord) $("orden").value = ord;
      } catch (e) { /* sin proyecto */ }
      estado("Listo. Carga los modelos y presiona «Colorear avance».");
      if ((C.gruposBloqueados || []).length) verificarAcceso().catch(function () {});
    } catch (e) {
      estado("No se pudo conectar con Trimble Connect. Abre esta página desde el visor 3D.", true);
    }
  }

  function leerLocal(k) { try { return localStorage.getItem("avnabla:" + k); } catch (e) { return null; } }
  function guardarLocal(k, v) { try { localStorage.setItem("avnabla:" + k, v); } catch (e) {} }

  // ------------------------------------------------------------ índice marca -> piezas del modelo
  async function indexar() {
    estado("Leyendo propiedades de los modelos cargados…");
    var modelos = await API.viewer.getObjects();
    todosIds = modelos.map(function (m) { return { modelId: m.modelId, objectRuntimeIds: (m.objects || []).map(function (o) { return o.id; }) }; });
    var asm = {}, partes = {}, asmSin = [], marcaPieza = {}, pesoObj = {};
    var total = 0; tornillos = [];
    for (var a = 0; a < modelos.length; a++) {
      var mid = modelos[a].modelId;
      var ids = (modelos[a].objects || []).map(function (o) { return o.id; });
      for (var i = 0; i < ids.length; i += 1000) {
        var lote = ids.slice(i, i + 1000);
        var props = await API.viewer.getObjectProperties(mid, lote);
        props.forEach(function (o) {
          if (esTornillo(o)) { tornillos.push({ modelId: mid, id: o.id }); return; }
          var pw = L.pesoDeObjeto(o, C.propiedadesPeso || []);
          if (pw) pesoObj[mid + ":" + o.id] = pw;
          var marca = L.marcaDeObjeto(o, C.propiedadesMarca);
          var esAsm = String(o.class || "").toUpperCase().indexOf("ASSEMBLY") >= 0;
          if (!marca) { if (esAsm) asmSin.push({ modelId: mid, id: o.id }); return; }
          if (esAsm) (asm[marca] = asm[marca] || []).push({ modelId: mid, id: o.id });
          else { (partes[marca] = partes[marca] || []).push({ modelId: mid, id: o.id }); marcaPieza[mid + ":" + o.id] = marca; }
        });
        total += lote.length;
        estado("Leyendo propiedades… " + total + " objetos");
      }
    }
    // ensambles sin marca propia (ej. Advance Steel): la marca se toma de sus piezas
    var cubiertas = {};
    for (var u = 0; u < asmSin.length; u += 40) {
      var lote0 = asmSin.slice(u, u + 40);
      var hh = await Promise.all(lote0.map(async function (x) {
        try { return await API.viewer.getHierarchyChildren(x.modelId, [x.id], 4, true); } catch (e) { return []; }
      }));
      lote0.forEach(function (x, j) {
        var ids = (hh[j] || []).map(function (e) { return e.id; });
        var m = null;
        for (var q = 0; q < ids.length && !m; q++) m = marcaPieza[x.modelId + ":" + ids[q]];
        if (!m) return;
        ids.forEach(function (i) { cubiertas[x.modelId + ":" + i] = 1; });
        (asm[m] = asm[m] || []).push({ modelId: x.modelId, id: x.id, hijos: ids });
      });
      estado("Leyendo ensambles… " + Math.min(u + 40, asmSin.length) + "/" + asmSin.length);
    }
    Object.keys(partes).forEach(function (m) {
      partes[m] = partes[m].filter(function (x) { return !cubiertas[x.modelId + ":" + x.id]; });
      if (!partes[m].length) delete partes[m];
    });
    // marcas con objeto ensamble: cada ensamble es una pieza física (se colorea con sus hijos)
    var idx = {};
    var listaAsm = [];
    Object.keys(asm).forEach(function (m) {
      asm[m].forEach(function (x) {
        if (x.hijos) (idx[m] = idx[m] || []).push({ modelId: x.modelId, ids: [x.id].concat(x.hijos), asm: true });
        else listaAsm.push({ m: m, x: x });
      });
    });
    for (var t = 0; t < listaAsm.length; t += 40) {
      var lote1 = listaAsm.slice(t, t + 40);
      var hijos = await Promise.all(lote1.map(async function (it) {
        try {
          var h = await API.viewer.getHierarchyChildren(it.x.modelId, [it.x.id], 4, true);
          return (h || []).map(function (e) { return e.id; });
        } catch (e) { return null; }
      }));
      lote1.forEach(function (it, j) {
        var inst = hijos[j] && hijos[j].length
          ? { modelId: it.x.modelId, ids: [it.x.id].concat(hijos[j]), asm: true }
          : { modelId: it.x.modelId, id: it.x.id, rec: true, asm: true };
        (idx[it.m] = idx[it.m] || []).push(inst);
      });
      estado("Agrupando piezas por ensamble… " + Math.min(t + 40, listaAsm.length) + "/" + listaAsm.length);
    }
    // marcas que solo aparecen en las piezas: agrupar por ensamble padre
    var soloPartes = Object.keys(partes).filter(function (m) { return !idx[m]; });
    for (var s = 0; s < soloPartes.length; s++) {
      var m = soloPartes[s], grupos = {};
      for (var k = 0; k < partes[m].length; k += 40) {
        var lote2 = partes[m].slice(k, k + 40);
        var claves = await Promise.all(lote2.map(async function (x) {
          try {
            var padres = await API.viewer.getHierarchyParents(x.modelId, [x.id], 4, false);
            if (padres && padres.length) return x.modelId + ":P" + padres[0].id;
          } catch (e) {}
          return x.modelId + ":" + x.id;
        }));
        lote2.forEach(function (x, j) {
          (grupos[claves[j]] = grupos[claves[j]] || { modelId: x.modelId, ids: [] }).ids.push(x.id);
        });
      }
      if (s % 20 === 0) estado("Agrupando piezas por ensamble… " + (s + 1) + "/" + soloPartes.length);
      idx[m] = Object.keys(grupos).map(function (g) { return { modelId: grupos[g].modelId, ids: grupos[g].ids }; });
    }
    // peso de cada pieza física: el del ensamble; si no lo trae, la suma de sus piezas
    Object.keys(idx).forEach(function (m) {
      idx[m].forEach(function (inst) {
        var ids = inst.ids || [inst.id];
        var w = inst.asm ? (pesoObj[inst.modelId + ":" + ids[0]] || 0) : 0;
        if (!w) for (var i = (inst.asm ? 1 : 0); i < ids.length; i++) w += pesoObj[inst.modelId + ":" + ids[i]] || 0;
        if (!w && inst.id) w = pesoObj[inst.modelId + ":" + inst.id] || 0;
        inst.peso = w;
      });
    });
    // posición (centro de la caja envolvente) de cada pieza física, para ordenar el avance por dirección
    try {
      var porModelo = {};
      Object.keys(idx).forEach(function (m) {
        idx[m].forEach(function (inst) {
          (porModelo[inst.modelId] = porModelo[inst.modelId] || []).push.apply(porModelo[inst.modelId], inst.ids || [inst.id]);
        });
      });
      var centro = {};
      var mods = Object.keys(porModelo);
      for (var mm = 0; mm < mods.length; mm++) {
        var lista = porModelo[mods[mm]];
        for (var b = 0; b < lista.length; b += 1000) {
          var cajas = await API.viewer.getObjectBoundingBoxes(mods[mm], lista.slice(b, b + 1000));
          (cajas || []).forEach(function (c) {
            var bx = c.boundingBox;
            if (!bx || !bx.min || !bx.max || !isFinite(bx.min.x) || !isFinite(bx.max.x)) return;
            centro[mods[mm] + ":" + c.id] = [(bx.min.x + bx.max.x) / 2, (bx.min.y + bx.max.y) / 2, (bx.min.z + bx.max.z) / 2];
          });
          estado("Leyendo posiciones… " + Math.min(b + 1000, lista.length) + "/" + lista.length);
        }
      }
      Object.keys(idx).forEach(function (m) {
        idx[m].forEach(function (inst) {
          var s = [0, 0, 0], n = 0;
          (inst.ids || [inst.id]).forEach(function (id) {
            var c = centro[inst.modelId + ":" + id];
            if (c) { s[0] += c[0]; s[1] += c[1]; s[2] += c[2]; n++; }
          });
          inst.c = n ? [s[0] / n, s[1] / n, s[2] / n] : null;
        });
      });
    } catch (e) { /* sin posiciones: se usa el orden interno */ }
    indice = idx;
    return idx;
  }

  // ------------------------------------------------------------ lectura del avance
  var msalApp = null;
  async function tokenGraph() {
    if (!C.clientId) throw new Error("Falta el clientId de Entra ID en config.js (lo da TI). Mientras tanto usa el modo CSV.");
    if (!msalApp) {
      msalApp = new msal.PublicClientApplication({
        auth: { clientId: C.clientId, authority: "https://login.microsoftonline.com/" + C.tenantId, redirectUri: C.redirectUri },
        cache: { cacheLocation: "localStorage" }
      });
      if (msalApp.initialize) await msalApp.initialize();
    }
    var pet = { scopes: ["Sites.Read.All"] };
    var cuentas = msalApp.getAllAccounts();
    if (cuentas.length) {
      try { return (await msalApp.acquireTokenSilent(Object.assign({ account: cuentas[0] }, pet))).accessToken; } catch (e) {}
    }
    return (await msalApp.acquireTokenPopup(pet)).accessToken;
  }

  async function leerSharePoint() {
    estado("Leyendo la lista de SharePoint…");
    var tk = await tokenGraph();
    var h = { Authorization: "Bearer " + tk };
    var r = await fetch("https://graph.microsoft.com/v1.0/sites/" + C.sharepointHost + ":" + C.sitePath, { headers: h });
    if (!r.ok) throw new Error("No se pudo abrir el sitio de SharePoint (" + r.status + ").");
    var sitio = await r.json();
    var f = C.campos;
    var url = "https://graph.microsoft.com/v1.0/sites/" + sitio.id + "/lists/" + encodeURIComponent(C.listName) +
      "/items?$top=999&$expand=fields($select=" + [f.marca, f.proyecto, f.etapa, f.cantidad, "Created"].join(",") + ")";
    var out = [], maxF = 0;
    while (url) {
      var rr = await fetch(url, { headers: h });
      if (!rr.ok) throw new Error("No se pudo leer la lista (" + rr.status + ").");
      var j = await rr.json();
      (j.value || []).forEach(function (it) {
        var x = it.fields || {};
        out.push({ marca: x[f.marca], proyecto: x[f.proyecto], etapa: x[f.etapa], cantidad: x[f.cantidad] });
        var tf = Date.parse(x.Created || it.createdDateTime || 0); if (tf > maxF) maxF = tf;
      });
      url = j["@odata.nextLink"];
    }
    ultimoArchivo = "lista de SharePoint (último reporte)";
    fechaAvance = maxF ? new Date(maxF) : null;
    return out;
  }

  // ---------- archivo dentro del proyecto de Trimble Connect
  async function tokenTC() {
    if (tokTC) return tokTC;
    var t = await API.extension.requestPermission("accesstoken");
    if (t && t !== "pending" && t !== "denied") { tokTC = t; return t; }
    if (t === "denied") throw new Error("Trimble Connect no dio permiso a la extensión. Acepta el acceso e inténtalo de nuevo.");
    estado("Acepta el permiso que muestra Trimble Connect…");
    return await new Promise(function (ok, mal) {
      esperaTok = ok;
      setTimeout(function () { mal(new Error("Acepta el permiso de acceso de Trimble Connect y vuelve a presionar «Colorear avance».")); }, 90000);
    });
  }

  async function tc(ruta, tk) {
    var r = await fetch(baseTC + ruta, { headers: { Authorization: "Bearer " + tk } });
    if (r.status === 401) { tokTC = null; throw new Error("La sesión de Trimble Connect venció; vuelve a presionar «Colorear avance»."); }
    if (!r.ok) throw new Error("Trimble Connect respondió " + r.status + " en " + ruta);
    return r.json();
  }

  // encuentra la región del proyecto (una sola vez) y devuelve los datos del proyecto
  async function asegurarBase(tk, pid) {
    if (baseTC) return await tc("/projects/" + pid, tk);
    var info = null;
    var bases = ["https://app.connect.trimble.com", "https://app21.connect.trimble.com", "https://app22.connect.trimble.com",
                 "https://app31.connect.trimble.com", "https://app32.connect.trimble.com"];
    for (var b = 0; b < bases.length && !info; b++) {
      try {
        var rr = await fetch(bases[b] + "/tc/api/2.0/projects/" + pid, { headers: { Authorization: "Bearer " + tk } });
        if (rr.ok) { info = await rr.json(); baseTC = bases[b] + "/tc/api/2.0"; }
      } catch (e) {}
    }
    if (!info) throw new Error("No pude abrir el proyecto con la API de Trimble Connect.");
    return info;
  }

  // ---------- control de acceso por grupo del proyecto (ej. EXTERNO)
  var acceso = null, diagAcceso = "";
  function lista(x) { return Array.isArray(x) ? x : (x && (x.items || x.data || x.users || x.members)) || []; }
  async function intentar(tk, rutas) {
    for (var i = 0; i < rutas.length; i++) {
      try {
        var r = await fetch(baseTC + rutas[i], { headers: { Authorization: "Bearer " + tk } });
        if (r.ok) { diagAcceso += "\n  OK " + rutas[i]; return await r.json(); }
        diagAcceso += "\n  " + r.status + " " + rutas[i];
      } catch (e) { diagAcceso += "\n  error " + rutas[i]; }
    }
    return null;
  }
  async function verificarAcceso() {
    var bloq = (C.gruposBloqueados || []).map(norm);
    if (!bloq.length || acceso === true) return;
    if (acceso === false) throw new Error("Sin acceso");
    diagAcceso = "Control de acceso (grupos bloqueados: " + C.gruposBloqueados.join(", ") + ")";
    var tk, proy;
    try { tk = await tokenTC(); proy = await API.project.getProject(); await asegurarBase(tk, proy.id); }
    catch (e) { diagAcceso += "\n  → no se pudo verificar (" + (e.message || e) + "); se permite el acceso"; acceso = true; return; }
    var yo = await intentar(tk, ["/users/me"]);
    var grupos = lista(await intentar(tk, ["/groups?projectId=" + proy.id, "/projects/" + proy.id + "/groups"]));
    if (!yo || !grupos.length) { diagAcceso += "\n  → no se pudo verificar; se permite el acceso"; acceso = true; return; }
    var miIds = [yo.id, yo.tiduuid, yo.uuid].filter(Boolean), miMail = String(yo.email || "").toLowerCase();
    var esMiembro = function (u) {
      return miIds.indexOf(u.id) >= 0 || miIds.indexOf(u.tiduuid) >= 0 || miIds.indexOf(u.userId) >= 0 ||
        (miMail && String(u.email || "").toLowerCase() === miMail);
    };
    acceso = true;
    for (var g = 0; g < grupos.length && acceso; g++) {
      if (bloq.indexOf(norm(grupos[g].name)) < 0) continue;
      var miembros = lista(grupos[g].users || grupos[g].members);
      if (!miembros.length) miembros = lista(await intentar(tk, ["/groups/" + grupos[g].id + "/users", "/groups/" + grupos[g].id + "/members"]));
      diagAcceso += "\n  grupo " + grupos[g].name + ": " + miembros.length + " miembros";
      if (miembros.some(esMiembro)) acceso = false;
    }
    diagAcceso += "\n  → " + (acceso ? "acceso permitido" : "acceso BLOQUEADO");
    if (!acceso) {
      document.body.innerHTML = '<div style="font-family:Segoe UI,Arial,sans-serif;padding:24px;color:#14325f">' +
        '<h3 style="margin:0 0 8px">Avance de producción</h3>' +
        '<p style="font-size:13px;color:#4b5563">Esta herramienta es de uso interno de NABLA Acero y no está disponible para tu usuario.</p></div>';
      throw new Error("Sin acceso");
    }
  }

  async function leerTrimble() {
    estado("Buscando el archivo en " + C.carpetaProduccion + "…");
    var tk = await tokenTC();
    var proy = await API.project.getProject();
    var info = null;
    if (!baseTC) {
      var bases = ["https://app.connect.trimble.com", "https://app21.connect.trimble.com", "https://app22.connect.trimble.com",
                   "https://app31.connect.trimble.com", "https://app32.connect.trimble.com"];
      for (var b = 0; b < bases.length && !info; b++) {
        try {
          var rr = await fetch(bases[b] + "/tc/api/2.0/projects/" + proy.id, { headers: { Authorization: "Bearer " + tk } });
          if (rr.ok) { info = await rr.json(); baseTC = bases[b] + "/tc/api/2.0"; }
        } catch (e) {}
      }
      if (!info) throw new Error("No pude abrir el proyecto con la API de Trimble Connect.");
    } else info = await tc("/projects/" + proy.id, tk);
    var carpeta = info.rootId;
    var partes = C.carpetaProduccion.split("/").filter(Boolean);
    for (var i = 0; i < partes.length; i++) {
      var items = await tc("/folders/" + carpeta + "/items", tk);
      var f = (items || []).filter(function (x) {
        return String(x.type).toUpperCase() === "FOLDER" && norm(x.name) === norm(partes[i]);
      })[0];
      if (!f) throw new Error("No encontré la carpeta «" + partes[i] + "» en Trimble Connect.");
      carpeta = f.id;
    }
    var arch = (await tc("/folders/" + carpeta + "/items", tk) || []).filter(function (x) {
      return String(x.type).toUpperCase() === "FILE" && /\.(xlsx|xlsm|xls|csv)$/i.test(x.name || "");
    });
    if (!arch.length) throw new Error("La carpeta " + C.carpetaProduccion + " no tiene archivos .xlsx o .csv.");
    var fecha = function (x) { return Date.parse(x.modifiedOn || x.modified || x.createdOn || 0) || 0; };
    arch.sort(function (x, y) { return fecha(y) - fecha(x); });
    var a = arch[0];
    estado("Leyendo " + a.name + "…");
    var du = await tc("/files/fs/" + a.id + "/downloadurl", tk);
    var url = du.url || du.downloadUrl || du;
    var resp = await fetch(url);
    if (!resp.ok) throw new Error("No se pudo descargar " + a.name + " (" + resp.status + ").");
    var buf = await resp.arrayBuffer();
    var filas = convertir(buf, a.name);
    ultimoArchivo = a.name;
    fechaAvance = fecha(a) ? new Date(fecha(a)) : null;
    return filas;
  }

  function norm(t) { return String(t || "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, ""); }

  // contenido (ArrayBuffer) de un .csv o .xlsx -> filas de avance
  function convertir(buf, nombre) {
    if (/\.csv$/i.test(nombre)) return L.leerCSV(new TextDecoder("utf-8").decode(buf));
    var wb = XLSX.read(new Uint8Array(buf), { type: "array" });
    var error = null;
    for (var s = 0; s < wb.SheetNames.length; s++) {
      var m = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[s]], { header: 1, raw: true, defval: "" });
      try { return L.leerTabla(m); } catch (e) { error = e; }
    }
    throw error || new Error("El archivo no tiene hojas.");
  }

  function leerArchivo() {
    return new Promise(function (ok, mal) {
      var fi = $("archivo").files[0];
      if (!fi) return mal(new Error("Elige el archivo CSV exportado de la lista."));
      var rd = new FileReader();
      rd.onload = function () {
        try { ultimoArchivo = fi.name; fechaAvance = fi.lastModified ? new Date(fi.lastModified) : null; ok(convertir(rd.result, fi.name)); }
        catch (e) { mal(e); }
      };
      rd.onerror = function () { mal(new Error("No se pudo leer el archivo.")); };
      rd.readAsArrayBuffer(fi);
    });
  }

  // ------------------------------------------------------------ coloreado
  function selector(lista) {
    var porModelo = {};
    lista.forEach(function (x) {
      var k = x.modelId + (x.rec ? "|r" : "");
      var g = porModelo[k] = porModelo[k] || { modelId: x.modelId, objectRuntimeIds: [], recursive: !!x.rec };
      if (x.ids) Array.prototype.push.apply(g.objectRuntimeIds, x.ids); else g.objectRuntimeIds.push(x.id);
    });
    return { modelObjectIds: Object.keys(porModelo).map(function (k) { return porModelo[k]; }) };
  }

  function prefijo(m) { var x = String(m).match(/([A-Z]+)\d+[A-Z]?$/); return x ? x[1] : ""; }
  // filtro de secundarios: "todo" | "sin" (ocultarlos) | "solo" (ver solo ellos)
  function modoSec() { return $("filtroSec").value; }
  function esSec(m) { return (C.prefijosOcultables || []).indexOf(prefijo(m)) >= 0; }
  function oculta(m) { var f = modoSec(); return f === "sin" ? esSec(m) : f === "solo" ? !esSec(m) : false; }
  async function aplicarFiltro() {
    if (!ultimo) return;
    if (ultimo.modo === "solo" && ultimo.visibles.length) {
      // igual que "Mostrar solo los seleccionados" del visor
      var sel = selector(ultimo.visibles), ok = false;
      try {
        ok = await API.viewer.isolateEntities(sel.modelObjectIds.map(function (g) {
          return { modelId: g.modelId, entityIds: g.objectRuntimeIds };
        }));
      } catch (e) { ok = false; }
      if (ok === false) {
        // respaldo: ocultar explícitamente todo lo que no es secundario
        var ver = {};
        sel.modelObjectIds.forEach(function (g) { g.objectRuntimeIds.forEach(function (id) { ver[g.modelId + ":" + id] = 1; }); });
        var ocultar = todosIds.map(function (g) {
          return { modelId: g.modelId, objectRuntimeIds: g.objectRuntimeIds.filter(function (id) { return !ver[g.modelId + ":" + id]; }) };
        }).filter(function (g) { return g.objectRuntimeIds.length; });
        if (ocultar.length) await API.viewer.setObjectState({ modelObjectIds: ocultar }, { visible: false });
      }
    }
    if (ultimo.ocultas.length) await API.viewer.setObjectState(selector(ultimo.ocultas), { visible: false });
  }
  function textoFiltro() {
    return ultimo && ultimo.modo === "sin" ? " (est. principal, sin " + textoOcultables() + ")"
      : ultimo && ultimo.modo === "solo" ? " (solo " + (C.prefijosOcultables || []).join(", ") + ")" : "";
  }
  // tornillos: clase IFC de fijación, o accesorio cuyo nombre/descripción indique perno
  function esTornillo(o) {
    var cl = String(o.class || "").toUpperCase();
    if (/FASTENER/.test(cl)) return true;
    if (!/ACCESSORY|PROXY/.test(cl)) return false;
    var t = ((o.product && (o.product.name + " " + (o.product.description || ""))) || "") + " " + (o.name || "");
    return /\b(bolt|perno|tornillo|tuerca|arandela|nut|washer|anchor)/i.test(t);
  }
  function textoOcultables() {
    var p = (C.prefijosOcultables || []).slice();
    if (C.ocultarTornillos !== false) p.push("tornillos");
    return p.join(", ");
  }

  // Orden en que se asigna el avance dentro de una misma marca (lo más avanzado va primero).
  // Se agrupa cada 0.5 m en el eje principal para que piezas alineadas se ordenen por el secundario.
  function comparadorOrden(modo) {
    var ejes = { xy: [[0, 1], [1, 1]], yx: [[1, 1], [0, 1]], xy_: [[0, -1], [1, -1]], yx_: [[1, -1], [0, -1]], z: [[2, 1], [0, 1]] }[modo] || [[0, 1], [1, 1]];
    var paso = 0.5;
    return function (a, b) {
      if (a.c && b.c) {
        var p = ejes[0], s = ejes[1];
        var da = Math.round(a.c[p[0]] / paso), db = Math.round(b.c[p[0]] / paso);
        if (da !== db) return (da - db) * p[1];
        if (Math.abs(a.c[s[0]] - b.c[s[0]]) > 1e-3) return (a.c[s[0]] - b.c[s[0]]) * s[1];
      } else if (a.c || b.c) return a.c ? -1 : 1;
      return (a.id || a.ids[0]) - (b.id || b.ids[0]);
    };
  }

  // ------------------------------------------------------------ cambio de marca (Excel de revisión de planos)
  // De «Revision_Planos_PDF» (5.3_LISTADOS) se leen las marcas viejas y su marca vigente:
  //  · hoja Resultado: observación «… CAMBIO DE MARCA → CL8108» (marca vieja = la de la fila)
  //                    y «CAMBIO DE MARCA: viene de VT8020 / antes cf168» (marca vigente = la de la fila)
  //  · hoja «Historial de marcas»: columnas Marca y «Buscar ahora en»
  var cambiosMarca = {}, antesDe = {}, viaAntes = {}, archivoCambios = "", cubAntes = [], cubCambio = [], ultimasSumas = {};
  function idxDespacho() {
    for (var i = C.etapas.length - 1; i >= 0; i--) if (/despach|env/i.test(C.etapas[i].nombre)) return i;
    return C.etapas.length - 1;
  }
  function verCambios() { var v = leerLocal("pintarCambios"); return v === null ? C.pintarCambioMarca !== false : v === "1"; }
  var tipoDe = {}, textoDe = {};   // marca -> PIEZA / ENSAMBLE · marca como está escrita (bc66, CL8112)
  function anotarCambio(vieja, nueva, reemplaza) {
    var v0 = String(vieja || "").trim(), n0 = String(nueva || "").trim();
    vieja = L.normalizarMarca(vieja); nueva = L.normalizarMarca(nueva);
    if (v0 && !textoDe[vieja]) textoDe[vieja] = v0;
    if (n0 && !textoDe[nueva]) textoDe[nueva] = n0;
    if (!vieja || !nueva || vieja === nueva) return;
    if (reemplaza) cambiosMarca[vieja] = nueva;
    if ((antesDe[nueva] = antesDe[nueva] || []).indexOf(vieja) < 0) antesDe[nueva].push(vieja);
  }
  function resolverMarca(m) {
    var n = m, k = 0;
    while (cambiosMarca[n] && k++ < 6) n = cambiosMarca[n];
    return n;
  }
  async function leerCambiosMarca() {
    cambiosMarca = {}; antesDe = {}; archivoCambios = ""; tipoDe = {}; textoDe = {};
    if (C.usarCambiosMarca === false) return;
    // con archivo de la computadora o SharePoint solo se usa si ya hay permiso de Trimble Connect (no se pide aquí)
    if ($("fuente").value !== "tc" && !tokTC) return;
    try {
      var tk = await tokenTC();
      var proy = await API.project.getProject();
      var info = await asegurarBase(tk, proy.id);
      var carpeta = info.rootId, partes = (C.carpetaRevision || "5_FAB/5.3_LISTADOS").split("/").filter(Boolean);
      for (var i = 0; i < partes.length; i++) {
        var items = await tc("/folders/" + carpeta + "/items", tk);
        var f = (items || []).filter(function (x) { return String(x.type).toUpperCase() === "FOLDER" && norm(x.name) === norm(partes[i]); })[0];
        if (!f) return;
        carpeta = f.id;
      }
      var re = new RegExp(C.patronRevision || "revisi[oó]n[ _-]*planos", "i");
      var arch = (await tc("/folders/" + carpeta + "/items", tk) || []).filter(function (x) {
        return String(x.type).toUpperCase() === "FILE" && /\.(xlsx|xlsm)$/i.test(x.name || "") && re.test(norm(x.name));
      });
      if (!arch.length) return;
      var fecha = function (x) { return Date.parse(x.modifiedOn || x.modified || x.createdOn || 0) || 0; };
      arch.sort(function (x, y) { return fecha(y) - fecha(x); });
      var du = await tc("/files/fs/" + arch[0].id + "/downloadurl", tk);
      var resp = await fetch(du.url || du.downloadUrl || du);
      if (!resp.ok) return;
      var wb = XLSX.read(new Uint8Array(await resp.arrayBuffer()), { type: "array" });
      leerCambiosLibro(wb);
      archivoCambios = arch[0].name;
    } catch (e) { /* sin el Excel de revisión de planos el avance se colorea igual */ }
  }
  function leerCambiosLibro(wb) {
    wb.SheetNames.forEach(function (sn) {
      var m = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true, defval: "" });
      var h = -1, cM = -1, cO = -1, cD = -1, cT = -1;
      for (var r = 0; r < Math.min(m.length, 60) && h < 0; r++) {
        var fila = (m[r] || []).map(norm);
        var im = fila.indexOf("marca");
        if (im < 0) continue;
        var io = -1, id = -1;
        fila.forEach(function (v, j) { if (/^observ/.test(v)) io = j; if (/^buscar ahora/.test(v)) id = j; });
        if (io >= 0 || id >= 0) { h = r; cM = im; cO = io; cD = id; cT = fila.indexOf("tipo"); }
      }
      if (h < 0) return;
      for (var k = h + 1; k < m.length; k++) {
        var row = m[k] || [], marcas = String(row[cM] || "").split("/").map(function (t) { return L.normalizarMarca(t); }).filter(Boolean);
        if (!marcas.length) continue;
        if (cT >= 0) {
          var tp = /PIEZA/i.test(String(row[cT])) ? "Pieza" : /ENSAMBLE|UNICA|ÚNICA/i.test(String(row[cT])) ? "Ensamble" : "";
          if (tp) String(row[cM] || "").split("/").forEach(function (t, j) {
            var mm = L.normalizarMarca(t); if (!mm) return;
            if (!tipoDe[mm]) tipoDe[mm] = /ÚNICA|UNICA/i.test(String(row[cT])) ? (j ? "Pieza" : "Ensamble") : tp;
            if (!textoDe[mm]) textoDe[mm] = String(t).trim();
          });
        }
        if (cD >= 0 && String(row[cD] || "").trim()) anotarCambio(marcas[0], String(row[cD]).trim(), true);
        if (cO >= 0) {
          var ob = String(row[cO] || "");
          var a = ob.match(/CAMBIO DE MARCA\s*(?:→|->)\s*([A-Za-z0-9]+)/i);
          if (a) anotarCambio(marcas[0], a[1], true);
          var b = ob.match(/CAMBIO DE MARCA:\s*(?:viene de|antes)\s+([A-Za-z0-9]+)/i);
          if (b) anotarCambio(b[1], marcas[0], false);
        }
      }
    });
  }
  // los registros de avance hechos con una marca vieja pasan a la marca vigente (si la vieja ya no está en el modelo)
  function reasignarMarcasViejas(lista) {
    viaAntes = {};
    var n = 0;
    var out = lista.map(function (f) {
      var v = L.normalizarMarca(f.marca);
      if (!v || !cambiosMarca[v] || (indice && indice[v])) return f;
      var nueva = resolverMarca(v);
      if (!nueva || nueva === v) return f;
      n++;
      var va = viaAntes[nueva] = viaAntes[nueva] || { de: {}, porEtapa: {} };
      va.de[v] = 1;
      var e = norm(f.etapa || "despacho");
      va.porEtapa[e] = (va.porEtapa[e] || 0) + (Number(String(f.cantidad || "0").replace(",", ".")) || 0);
      return Object.assign({}, f, { marca: nueva, marcaAntes: v });
    });
    Object.keys(viaAntes).forEach(function (m) {
      var va = viaAntes[m];
      va.piezas = Math.round(Math.max.apply(null, Object.keys(va.porEtapa).map(function (k) { return va.porEtapa[k]; }).concat([0])));
      Object.keys(va.de).forEach(function (v) { if ((antesDe[m] = antesDe[m] || []).indexOf(v) < 0) antesDe[m].push(v); });
    });
    reasignarMarcasViejas.n = n;
    return out;
  }
  function etiquetaAntes(m) {
    var a = antesDe[m];
    if (!a || !a.length) return "";
    var col = viaAntes[m] ? (C.colorMarcaAnterior || "#8E44AD") : "#6b7280";
    return '<div style="font-size:10.5px;color:' + col + '" title="' + (viaAntes[m] ? "Hay avance reportado con la marca anterior" : "Cambio de marca") + '">antes ' + a.join(", ") + "</div>";
  }
  function coincideFiltro(m, f) {
    return !f || m.indexOf(f) >= 0 || (antesDe[m] || []).some(function (v) { return v.indexOf(f) >= 0; });
  }
  function avisoViejas(f) {
    if (!f) return "";
    var v = Object.keys(cambiosMarca).filter(function (x) { return x.indexOf(f) >= 0; }).slice(0, 8);
    return v.length ? '<div class="aviso" style="background:#f3e8fa;border-color:#d7bde2;color:#5b2c6f">' + v.map(function (x) {
      return "<b>" + x + "</b> ya no existe: ahora es <b>" + resolverMarca(x) + "</b>";
    }).join("<br>") + "</div>" : "";
  }

  // Excel de cambios de marca con formato (ExcelJS se carga solo al presionar el botón)
  function cargarLib(src, global) {
    return new Promise(function (ok, mal) {
      if (window[global]) return ok();
      var s = document.createElement("script"); s.src = src;
      s.onload = function () { ok(); }; s.onerror = function () { mal(new Error("No se pudo cargar " + src)); };
      document.head.appendChild(s);
    });
  }
  function filasCambios() {
    var envDe = function (m) { return datosEnv && datosEnv.porMarca[m] ? datosEnv.porMarca[m].map(function (x) { return x.envio + " (" + x.q + ")"; }).join(", ") : ""; };
    var iDesp = idxDespacho(), out = [];
    Object.keys(antesDe).sort().forEach(function (nueva) {
      antesDe[nueva].forEach(function (vieja) {
        var s = ultimasSumas[nueva] || [], va = viaAntes[nueva], conVieja = !!(va && va.de[vieja]);
        var renombrada = !!cambiosMarca[vieja], nMod = indice && indice[nueva] ? indice[nueva].length : 0;
        var desp = Math.round(s[iDesp] || 0), tipo = tipoDe[nueva] || tipoDe[vieja] || (nMod ? "Ensamble" : "");
        var tv = textoDe[vieja] || vieja, tn = textoDe[nueva] || nueva;
        out.push({
          vieja: tv, nueva: tn, clase: tipo, orden: (conVieja ? 0 : 1) * 10 + (tipo === "Pieza" ? 1 : 0),
          tipo: renombrada ? "Marca anterior eliminada" : "Marca partida",
          queHacer: renombrada ? "El plano de " + tv + " ya no es válido: usar el plano de " + tn + "."
                               : "Parte de " + tv + " ahora es " + tn + "; " + tv + " sigue vigente con menos piezas.",
          enModelo: nMod, etapas: C.etapas.map(function (e, i) { return Math.round(s[i] || 0); }),
          conVieja: conVieja ? Object.keys(va.porEtapa).map(function (k) { return k.charAt(0).toUpperCase() + k.slice(1) + ": " + va.porEtapa[k]; }).join(", ") : "",
          envios: envDe(nueva),
          estado: !nMod ? (tipo === "Pieza" ? "Pieza (se envía con su ensamble)" : "No está en los modelos cargados")
                : desp >= nMod ? "Enviado completo" : desp > 0 ? "Enviado parcial (" + desp + " de " + nMod + ")" : "Sin enviar"
        });
      });
    });
    out.sort(function (a, b) { return a.orden - b.orden || String(a.nueva).localeCompare(String(b.nueva), "es", { numeric: true }); });
    return out;
  }
  async function excelCambios() {
    var filasX = filasCambios();
    if (!filasX.length) { estado("No hay cambios de marca para exportar.", true); return; }
    estado("Preparando el Excel de cambios de marca…");
    try {
      await cargarLib("exceljs.min.js?v=1.23", "ExcelJS");
      await cargarLib("logo-nabla.js?v=1.23", "LOGO_NABLA");
    } catch (e) { estado(e.message, true); return; }
    var AZUL = "FF1F3864", NAR = "FFE8622C", MOR = "FFE4D7F0", MORT = "FF5B2C6F", GRIS = "FF6B7280";
    var wb = new ExcelJS.Workbook(); wb.creator = "NABLA Acero · Avance de producción";
    var ws = wb.addWorksheet("Cambios de marca", { views: [{ state: "frozen", ySplit: 9, showGridLines: false }],
      pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 1, margins: { left: .3, right: .3, top: .4, bottom: .4, header: .2, footer: .2 } } });
    var cols = [["#", 5], ["Marca anterior", 15], ["Marca vigente", 15], ["Pieza / ensamble", 11], ["Tipo de cambio", 22], ["Qué hacer", 52], ["Pzas en el modelo", 11]]
      .concat(C.etapas.map(function (e) { return [e.nombre + " (reportado)", 12]; }))
      .concat([["Reportado con la marca anterior", 26], ["Envíos", 22], ["Estado del envío", 30]]);
    cols.forEach(function (c, i) { ws.getColumn(i + 1).width = c[1]; });
    var nC = cols.length, ult = String.fromCharCode(64 + nC);
    // encabezado con logo
    try {
      var img = wb.addImage({ base64: window.LOGO_NABLA, extension: "png" });
      ws.addImage(img, { tl: { col: 0.15, row: 0.25 }, ext: { width: 175, height: 46 } });
    } catch (e) {}
    ws.mergeCells("D1:" + ult + "1"); ws.mergeCells("D2:" + ult + "2"); ws.mergeCells("D3:" + ult + "3");
    ws.getCell("D1").value = "CAMBIOS DE MARCA · AVANCE DE PRODUCCIÓN";
    ws.getCell("D1").font = { bold: true, size: 15, color: { argb: AZUL } };
    var proy = $("proyecto").value.trim();
    ws.getCell("D2").value = "Proyecto " + proy + "   ·   generado " + new Date().toLocaleString("es-GT", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
    ws.getCell("D2").font = { size: 11, color: { argb: "FF374151" } };
    ws.getCell("D3").value = "Avance: " + (ultimoArchivo || "—") + (fechaAvance ? " (" + fechaAvance.toLocaleDateString("es-GT") + ")" : "") +
      "   ·   cambios de marca: " + (archivoCambios || "revisión de planos");
    ws.getCell("D3").font = { size: 9, italic: true, color: { argb: GRIS } };
    [1, 2, 3].forEach(function (r) { ws.getRow(r).height = r === 1 ? 24 : 16; });
    for (var c = 1; c <= nC; c++) ws.getCell(4, c).border = { bottom: { style: "medium", color: { argb: NAR } } };
    // resumen
    var nElim = filasX.filter(function (f) { return f.tipo === "Marca anterior eliminada"; }).length;
    var nCon = filasX.filter(function (f) { return f.conVieja; }).length;
    ws.mergeCells("A6:" + ult + "6");
    ws.getCell("A6").value = filasX.length + " cambios de marca  ·  " + nElim + " marcas anteriores eliminadas (renombradas o sumadas a otra)  ·  " +
      (filasX.length - nElim) + " marcas partidas  ·  " + nCon + " con avance reportado con la marca anterior";
    ws.getCell("A6").font = { bold: true, size: 11, color: { argb: AZUL } };
    ws.mergeCells("A7:" + ult + "7");
    ws.getCell("A7").value = "Marca anterior = la del plano viejo o la que reportó producción.  Marca vigente = la del modelo y el listado actual.  " +
      "Las filas moradas tienen avance reportado con la marca anterior (ese avance ya se sumó a la marca vigente).";
    ws.getCell("A7").font = { size: 9, color: { argb: GRIS } }; ws.getCell("A7").alignment = { wrapText: true, vertical: "top" };
    ws.getRow(7).height = 26;
    // tabla
    var hr = ws.getRow(9);
    cols.forEach(function (c, i) { hr.getCell(i + 1).value = c[0]; });
    hr.height = 30;
    hr.eachCell(function (cell) {
      cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 10 };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: AZUL } };
      cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    });
    filasX.forEach(function (f, k) {
      var vals = [k + 1, f.vieja, f.nueva, f.clase, f.tipo, f.queHacer, f.enModelo].concat(f.etapas).concat([f.conVieja || "—", f.envios || "—", f.estado]);
      var row = ws.addRow(vals);
      row.alignment = { vertical: "top", wrapText: true };
      row.font = { size: 10 };
      row.eachCell({ includeEmpty: true }, function (cell, ci) {
        cell.border = { bottom: { style: "thin", color: { argb: "FFD9DCE1" } } };
        if (ci === 1 || ci === 4 || ci === 7 || (ci > 7 && ci <= 7 + C.etapas.length)) cell.alignment = { horizontal: "center", vertical: "top" };
        if (f.conVieja) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: MOR } };
      });
      row.getCell(2).font = { size: 10, strike: f.tipo === "Marca anterior eliminada", color: { argb: GRIS } };
      row.getCell(3).font = { size: 10, bold: true, color: { argb: AZUL } };
      if (f.conVieja) row.getCell(8 + C.etapas.length).font = { size: 10, bold: true, color: { argb: MORT } };
      var est = row.getCell(nC), ce = /completo/.test(f.estado) ? ["FFC6EFCE", "FF1E6B34"] : /parcial/.test(f.estado) ? ["FFFFEB9C", "FF7A5B00"] : /Sin|Pieza/.test(f.estado) ? ["FFF2F2F2", "FF4B5563"] : ["FFFFC7CE", "FF9C0006"];
      est.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ce[0] } }; est.font = { size: 10, bold: true, color: { argb: ce[1] } };
    });
    ws.autoFilter = { from: { row: 9, column: 1 }, to: { row: 9 + filasX.length, column: nC } };
    ws.headerFooter.oddFooter = "&L&8NABLA Acero · Cambios de marca · Proyecto " + proy + "&R&8Página &P de &N";
    var buf = await wb.xlsx.writeBuffer();
    var nombre = "Cambios_de_marca_" + (proy || "proyecto") + "_" + new Date().toISOString().slice(0, 10) + ".xlsx";
    var a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
    a.download = nombre; document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    estado("Descargado " + nombre + " · " + filasX.length + " cambios de marca.");
  }

  async function colorear(soloReleer) {
    if (!API) return;
    ocupado(true);
    try {
      await verificarAcceso();
      var proyecto = $("proyecto").value.trim();
      guardarLocal("proyecto:" + $("proyecto").dataset.pid, proyecto);
      guardarLocal("orden:" + $("proyecto").dataset.pid, $("orden").value);
      if (!indice) await indexar();
      if (!Object.keys(indice).length) {
        estado("No encontré marcas en los modelos cargados. Revisa en «Diagnóstico» en qué propiedad está la marca.", true);
        return;
      }
      var fu = $("fuente").value;
      filas = fu === "sp" ? await leerSharePoint() : fu === "tc" ? await leerTrimble() : await leerArchivo();
      await leerCambiosMarca();
      filas = reasignarMarcasViejas(filas);
      var sumas = L.sumarAvance(filas, proyecto, C.etapas);
      ultimasSumas = sumas;
      datosEnv = L.sumarEnvios(filas, proyecto);
      var envios = datosEnv.envios, nE = envios.length;
      if (nE && (envSelUltimo || envios.indexOf(envSel) < 0)) { envSel = envios[nE - 1]; envSelUltimo = true; }
      var porEnvio = $("modoColor").value === "envio";
      if (porEnvio && !nE) { porEnvio = false; estado("El archivo no trae números de envío; se colorea por etapa.", true); }
      var envCub = [[]].concat(envios.map(function () { return []; }));
      var envRes = [];
      var colores = [C.colorSinAvance].concat(C.etapas.map(function (e) { return e.color; }));
      var cubetas = colores.map(function () { return []; });
      var resumen = [], ocultas = [], visibles = [], modo = modoSec();
      cubAntes = []; cubCambio = [];
      if (modo !== "todo" && C.ocultarTornillos !== false) Array.prototype.push.apply(ocultas, tornillos);
      Object.keys(indice).sort().forEach(function (m) {
        if (oculta(m)) { if (modo === "sin") Array.prototype.push.apply(ocultas, indice[m]); return; }
        if (modo === "solo") Array.prototype.push.apply(visibles, indice[m]);
        var inst = indice[m].slice().sort(comparadorOrden($("orden").value));
        var s = sumas[m] || C.etapas.map(function () { return 0; });
        var rep = L.repartir(inst.length, s);
        // las primeras piezas reciben la etapa más avanzada
        var pos = 0, kg = rep.map(function () { return 0; }), kgTot = 0;
        for (var b = rep.length - 1; b >= 0; b--) {
          for (var q = 0; q < rep[b]; q++) { var it = inst[pos++]; cubetas[b].push(it); kg[b] += it.peso || 0; kgTot += it.peso || 0; }
        }
        // avance reportado con una marca anterior: esas piezas (las más avanzadas) se marcan aparte
        if (viaAntes[m]) {
          var conAv = inst.length - rep[0], nAnt = Math.min(viaAntes[m].piezas || 0, conAv);
          for (var qa = 0; qa < nAnt; qa++) cubAntes.push(inst[qa]);
        }
        // marca que viene de un cambio de marca (todas sus piezas; las de arriba tienen prioridad)
        if (antesDe[m]) for (var qc = (viaAntes[m] ? Math.min(viaAntes[m].piezas || 0, inst.length - rep[0]) : 0); qc < inst.length; qc++) cubCambio.push(inst[qc]);
        resumen.push({ marca: m, total: inst.length, rep: rep, kg: kg, kgTot: kgTot, reportado: !!sumas[m] });
        // por envío: en orden correlativo, el envío más antiguo toma las primeras piezas del orden elegido
        var lst = datosEnv.porMarca[m] || [], p2 = 0, repE = envCub.map(function () { return 0; }), kgE = repE.slice(), envM = [];
        lst.forEach(function (x) {
          var k = envios.indexOf(x.envio) + 1;
          for (var q = 0; q < x.q && p2 < inst.length; q++) { var it2 = inst[p2++]; envCub[k].push(it2); repE[k]++; kgE[k] += it2.peso || 0; }
          envM.push(x.envio);
        });
        for (; p2 < inst.length; p2++) { envCub[0].push(inst[p2]); repE[0]++; kgE[0] += inst[p2].peso || 0; }
        envRes.push({ marca: m, total: inst.length, rep: repE, kg: kgE, kgTot: kgTot, envios: envM,
                      ultimo: envM.length ? envM[envM.length - 1] : "", reportado: lst.length > 0 });
      });
      var nombres = ["Sin avance"].concat(C.etapas.map(function (e) { return e.nombre; }));
      // «Enviado»: todo lo despachado en un solo color (también lo reportado con una marca anterior)
      var soloEnv = $("modoColor").value === "enviado";
      if (soloEnv) {
        var iD = idxDespacho() + 1, noEnv = [];
        cubetas.forEach(function (l, i) { if (i !== iD) Array.prototype.push.apply(noEnv, l); });
        cubetas = [noEnv, cubetas[iD]];
        colores = [C.colorSinAvance, C.colorEnviado || C.etapas[iD - 1].color];
        nombres = ["Sin enviar", "Enviado"];
      }
      if (porEnvio) {
        cubetas = envCub;
        colores = [C.colorSinAvance].concat(L.coloresEnvios(envios, envSel));
        nombres = ["Sin envío"].concat(envios.map(function (e) { return "Envío " + e; }));
      }
      estado("Aplicando colores…");
      await API.viewer.setObjectState(undefined, { color: "reset", visible: "reset" });
      if (C.atenuarResto) await API.viewer.setObjectState(undefined, { color: { r: 225, g: 225, b: 225, a: 70 } });
      for (var c = 0; c < colores.length; c++) {
        if (cubetas[c].length) await API.viewer.setObjectState(selector(cubetas[c]), { color: L.rgba(colores[c], 255) });
      }
      if (verCambios() && !soloEnv) {
        if (cubCambio.length) await API.viewer.setObjectState(selector(cubCambio), { color: L.rgba(C.colorCambioMarca || "#C39BD3", 255) });
        if (cubAntes.length) await API.viewer.setObjectState(selector(cubAntes), { color: L.rgba(C.colorMarcaAnterior || "#8E44AD", 255) });
      }
      if (porEnvio) resumen = envRes.slice().sort(function (x, y) {
        if (!!x.ultimo !== !!y.ultimo) return x.ultimo ? -1 : 1;
        if (x.ultimo !== y.ultimo) return Number(y.ultimo) - Number(x.ultimo);
        return x.marca < y.marca ? -1 : 1;
      });
      else resumen.sort(function (x, y) {
        var ax = x.total - x.rep[0], ay = y.total - y.rep[0];
        if ((ax > 0) !== (ay > 0)) return ax > 0 ? -1 : 1;
        if (ax > 0) {
          for (var i = x.rep.length - 1; i >= 1; i--) if (x.rep[i] !== y.rep[i]) return y.rep[i] - x.rep[i];
        }
        return x.marca < y.marca ? -1 : 1;
      });
      var noEnc = Object.keys(sumas).filter(function (m) { return !indice[m] && !oculta(m); });
      if (porEnvio) noEnc = Object.keys(datosEnv.porMarca).filter(function (m) { return !indice[m] && !oculta(m); });
      ultimo = { resumen: resumen, noEnc: noEnc, cubetas: cubetas, colores: colores, ocultas: ocultas, visibles: visibles, modo: modo,
                 porEnvio: porEnvio, soloEnv: soloEnv, nombres: nombres, env: { envios: envios, cubetas: envCub } };
      await aplicarFiltro();
      pintarPanel();
      var hora = new Date().toLocaleTimeString("es-GT", { hour: "2-digit", minute: "2-digit" });
      $("fechaAvance").innerHTML = fechaAvance
        ? "Avance al <b>" + fechaAvance.toLocaleString("es-GT", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) +
          "</b><br><span>" + (fu === "sp" ? "fecha del " : "fecha del archivo ") + ultimoArchivo + "</span>"
        : (ultimoArchivo ? "Archivo: " + ultimoArchivo : "");
      estado("Leído a las " + hora + " · " + resumen.length + " marcas en el modelo" +
        textoFiltro() + " · " + filas.length + " registros" +
        (reasignarMarcasViejas.n ? " · " + reasignarMarcasViejas.n + " con marca anterior (pasados a la marca vigente)" : "") + ".");
      programarAuto();
    } catch (e) {
      estado(e.message || String(e), true);
    } finally {
      ocupado(false);
    }
  }

  function programarAuto() {
    if (temporizador) clearInterval(temporizador);
    if ($("fuente").value !== "csv" && C.autoActualizarMin > 0) {
      temporizador = setInterval(function () { colorear(true); }, C.autoActualizarMin * 60000);
    }
  }

  async function quitarColores() {
    if (!API) return;
    if (temporizador) clearInterval(temporizador);
    await API.viewer.setObjectState(undefined, { color: "reset", visible: "reset" });
    estado("Colores restablecidos.");
  }

  // ------------------------------------------------------------ panel: leyenda y tabla
  function ton(kg) { return (kg / 1000).toLocaleString("es-GT", { minimumFractionDigits: 1, maximumFractionDigits: 1 }); }

  var ICO_SEL = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M4 3l7 17 2.5-7.5L21 10z"/></svg>';
  var ICO_OJO = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';

  // sección «Cambios de marca» de la leyenda (modo Etapa y modo Envío)
  function htmlCambios(sinPintar) {
    var html = "";
    // aviso: avance reportado con marcas que ya cambiaron
    var va = Object.keys(viaAntes);
    if (ultimo && va.length) {
      html += '<div class="aviso" style="margin-top:10px;background:#f3e8fa;border-color:#d7bde2;color:#5b2c6f"><b>⚠ Hay avance reportado con marcas que cambiaron.</b> ' +
        "Se sumó a la marca vigente del modelo:<br>" + va.slice(0, 10).map(function (m) {
          return "· <b>" + Object.keys(viaAntes[m].de).join(", ") + "</b> → <b>" + m + "</b> (" +
            Object.keys(viaAntes[m].porEtapa).map(function (k) { return k + " " + viaAntes[m].porEtapa[k]; }).join(", ") + ")";
        }).join("<br>") + (va.length > 10 ? "<br>· … y " + (va.length - 10) + " más (ver Excel)" : "") + "</div>";
    }
    if (ultimo && (cubAntes.length || cubCambio.length || Object.keys(antesDe).length)) {
      var kgA = cubAntes.reduce(function (a, x) { return a + (x.peso || 0); }, 0);
      var kgC = cubCambio.reduce(function (a, x) { return a + (x.peso || 0); }, 0);
      var fila = function (col, nom, lst, kgx, key) {
        return '<tr' + (lst.length ? "" : ' class="vacia"') + '><td><span class="sw" style="background:' + col + '"></span>' + nom + '</td><td class="num">' + lst.length +
          '</td><td class="num">' + ton(kgx) + '</td><td class="num"></td><td class="accs">' + (lst.length ? '<button class="ico" data-' + key + '="0" title="Seleccionar en el modelo">' +
          ICO_SEL + '</button><button class="ico" data-' + key + '="1" title="Mostrar solo estas piezas">' + ICO_OJO + "</button>" : "") + "</td></tr>";
      };
      var ej = Object.keys(antesDe).filter(function (m) { return indice && indice[m]; }).slice(0, 3)
        .map(function (m) { return antesDe[m].join("/") + " → " + m; }).join(", ");
      html += '<div class="tit" style="margin-top:10px">Cambios de marca</div>' +
        (sinPintar ? '<div class="ayudaSec" style="margin:2px 0 4px">En «Enviado» no se pinta de morado: lo enviado mantiene su color.</div>'
          : '<label class="chk" style="display:flex;align-items:center;gap:6px;font-size:12px;margin:2px 0 4px"><input type="checkbox" id="chkCambios"' +
        (verCambios() ? " checked" : "") + "> Pintar en el modelo (tapa el color de etapa o envío)</label>") +
        '<table class="ley"><tbody>' +
        fila(C.colorMarcaAnterior || "#8E44AD", "Avance reportado con marca anterior", cubAntes, kgA, "ant") +
        fila(C.colorCambioMarca || "#C39BD3", "Marca vigente que viene de otra marca", cubCambio, kgC, "cmb") +
        "</tbody></table>" +
        '<div class="nota" style="display:block">' + (ej ? "Ej.: " + ej + (Object.keys(antesDe).length > 3 ? "…" : "") + ". " : "") +
        "En la tabla, «antes …» indica la marca anterior. Datos de " + (archivoCambios || "la revisión de planos") + ".</div>";
    } else if (ultimo && C.usarCambiosMarca !== false && !archivoCambios) {
      html += '<div class="nota" style="display:block">Cambios de marca: no encontré el Excel de revisión de planos en ' + (C.carpetaRevision || "5_FAB/5.3_LISTADOS") + ".</div>";
    }
    if (ultimo && Object.keys(antesDe).length)
      html += '<button id="btnExcelCambios" style="margin-top:6px;width:100%">Descargar Excel de cambios de marca</button>';
    return html;
  }

  function pintarLeyendaEnvio() {
    var u = ultimo, envs = u.env.envios, n = envs.length, cuentas = [], kgs = [], kgTot = 0, pzTot = 0;
    for (var i = 0; i <= n; i++) {
      cuentas[i] = u.cubetas[i].length;
      kgs[i] = u.cubetas[i].reduce(function (a, x) { return a + (x.peso || 0); }, 0);
      kgTot += kgs[i]; pzTot += cuentas[i];
    }
    var pct = function (kg) { return kgTot ? (100 * kg / kgTot).toFixed(1) + "%" : ""; };
    // grupos de color: último (naranja), elegido (azul fuerte), enviados antes (azul), sin enviar (gris)
    var kUlt = n, kSel = envs.indexOf(envSel) + 1, grupos = [];
    var suma = function (ks) {
      var lst = [], pz = 0, kg = 0;
      ks.forEach(function (k) { Array.prototype.push.apply(lst, u.cubetas[k]); pz += cuentas[k]; kg += kgs[k]; });
      return { lst: lst, pz: pz, kg: kg };
    };
    grupos.push(Object.assign({ nombre: "Último envío " + envs[n - 1], color: L.COLOR_SEL }, suma([kUlt])));
    if (kSel > 0 && kSel !== kUlt) grupos.push(Object.assign({ nombre: "Envío elegido " + envSel, color: L.COLOR_ELEGIDO }, suma([kSel])));
    var antes = []; for (var k = 1; k < n; k++) if (k !== kSel) antes.push(k);
    grupos.push(Object.assign({ nombre: "Enviado antes <span style='color:#9ca3af'>(" + antes.length + " envíos)</span>", color: L.COLOR_ENVIADO }, suma(antes)));
    grupos.push(Object.assign({ nombre: "Sin enviar", color: C.colorSinAvance }, suma([0])));
    u.grupos = grupos;
    var desp = kgTot - kgs[0], despPz = pzTot - cuentas[0];
    var html = '<div class="tit">Envíos</div>' +
      '<div class="acum"><span class="en">Enviado</span><div class="bar"><span style="width:' + (kgTot ? (100 * desp / kgTot).toFixed(1) : 0) +
      '%;background:' + L.COLOR_ENVIADO + '"></span></div><span class="vl">' + pct(desp) + " · " + ton(desp) + " t · " + despPz + " pzas</span></div>" +
      '<table class="ley"><thead><tr><th>Color</th><th class="num">Pzas</th><th class="num">Ton</th><th class="num">% peso</th><th></th></tr></thead><tbody>' +
      grupos.map(function (g, gi) {
        var acc = g.pz ? '<button class="ico" data-gsel="' + gi + '" title="Seleccionar en el modelo">' + ICO_SEL + "</button>" +
          '<button class="ico" data-gsolo="' + gi + '" title="Mostrar solo estas piezas">' + ICO_OJO + "</button>" : "";
        return "<tr" + (!g.pz ? ' class="vacia"' : "") + '><td><span class="sw" style="background:' + g.color + '"></span>' + g.nombre +
          '</td><td class="num">' + g.pz + '</td><td class="num">' + ton(g.kg) + '</td><td class="num">' + pct(g.kg) + '</td><td class="accs">' + acc + "</td></tr>";
      }).join("") +
      '<tr class="tot"><td>Total en modelo</td><td class="num">' + pzTot + '</td><td class="num">' + ton(kgTot) +
      '</td><td class="num">100%</td><td class="accs"><button class="ico" id="btnTodo" title="Volver a mostrar todo el modelo">' + ICO_OJO + "</button></td></tr>" +
      "</tbody></table>" +
      '<details style="margin-top:8px"><summary>Detalle por envío (' + n + ")</summary>" +
      '<div class="scrollLey"><table class="ley"><thead><tr><th>Envío</th><th class="num">Pzas</th><th class="num">Ton</th><th></th></tr></thead><tbody>' +
      envs.map(function (e, k) { return k + 1; }).reverse().map(function (k) {
        var acc = cuentas[k] ? '<button class="ico" data-sel="' + k + '" title="Seleccionar en el modelo">' + ICO_SEL + "</button>" +
          '<button class="ico" data-solo="' + k + '" title="Mostrar solo estas piezas">' + ICO_OJO + "</button>" : "";
        return "<tr" + (!cuentas[k] ? ' class="vacia"' : "") + '><td><span class="sw" style="background:' + u.colores[k] + '"></span>' + envs[k - 1] +
          ' <span style="color:#9ca3af">#' + k + '</span></td><td class="num">' + cuentas[k] + '</td><td class="num">' + ton(kgs[k]) +
          '</td><td class="accs">' + acc + "</td></tr>";
      }).join("") + "</tbody></table></div></details>" + htmlCambios();
    $("leyenda").innerHTML = html;
    $("encTabla").innerHTML = "<th>Marca</th><th class='num'>Pzas</th><th class='num'>Ton</th><th class='num' title='Piezas enviadas'>Env</th>" +
      "<th class='num'>Últ. envío</th><th></th>";
  }

  // ------------------------------------------------------------ cuadro del envío seleccionado (último por defecto)
  function pintarCardEnvio() {
    var sec = $("secEnvio");
    if (!datosEnv || !datosEnv.envios.length) { sec.style.display = "none"; return; }
    sec.style.display = "";
    var envs = datosEnv.envios, k = envs.indexOf(envSel), esUlt = k === envs.length - 1;
    $("selEnvio").innerHTML = envs.slice().reverse().map(function (e, i) {
      return '<option value="' + e + '"' + (e === envSel ? " selected" : "") + ">Envío " + e + (i === 0 ? " (último)" : "") + "</option>";
    }).join("");
    $("titEnvio").textContent = esUlt ? "Último envío" : "Envío seleccionado";
    $("numEnvio").innerHTML = envSel + "<span>n.º " + (k + 1) + " de " + envs.length + "</span>";
    $("numEnvio").style.color = esUlt ? L.COLOR_SEL : L.COLOR_ELEGIDO;
    document.querySelector(".cardEnv").style.borderLeftColor = esUlt ? L.COLOR_SEL : L.COLOR_ELEGIDO;
    // marcas del envío: peso del listado de producción (Peso Uni) o, si no viene, del modelo
    var lineas = [], pz = 0, kg = 0;
    Object.keys(datosEnv.porMarca).forEach(function (m) {
      datosEnv.porMarca[m].forEach(function (x) {
        if (x.envio !== envSel) return;
        var enModelo = !!(indice && indice[m]);
        var pu = datosEnv.pesoUni[m] || (enModelo ? (indice[m].reduce(function (a, it) { return a + (it.peso || 0); }, 0) / indice[m].length) : 0);
        lineas.push({ marca: m, q: x.q, kg: pu * x.q, enModelo: enModelo });
        pz += x.q; kg += pu * x.q;
      });
    });
    lineas.sort(function (a, b) { return b.kg - a.kg || (a.marca < b.marca ? -1 : 1); });
    var acumKg = 0;
    envs.slice(0, k + 1).forEach(function (e) {
      Object.keys(datosEnv.porMarca).forEach(function (m) {
        datosEnv.porMarca[m].forEach(function (x) { if (x.envio === e) acumKg += (datosEnv.pesoUni[m] || 0) * x.q; });
      });
    });
    $("kpisEnvio").innerHTML = "<div><b>" + lineas.length + "</b><span>marcas</span></div><div><b>" + pz.toLocaleString("es-GT") +
      "</b><span>piezas</span></div><div><b>" + ton(kg) + "</b><span>toneladas</span></div>" +
      (acumKg ? "<div><b>" + ton(acumKg) + "</b><span>t acumuladas</span></div>" : "");
    $("cuerpoEnvio").innerHTML = lineas.map(function (l) {
      return '<tr class="click" data-m="' + l.marca + '"><td' + (l.enModelo ? "" : ' class="fuera" title="No está en el modelo cargado"') + ">" + l.marca +
        (l.enModelo ? "" : " (no en modelo)") + etiquetaAntes(l.marca) + '</td><td class="num">' + l.q + '</td><td class="num">' + (l.kg ? ton(l.kg) : "") + "</td></tr>";
    }).join("");
    var hay = ultimo && ultimo.env && (ultimo.env.cubetas[k + 1] || []).length;
    $("btnSelEnv").disabled = $("btnSoloEnv").disabled = !hay;
  }


  async function cambiarEnvioSel(e) {
    envSel = e; envSelUltimo = datosEnv && e === datosEnv.envios[datosEnv.envios.length - 1];
    if (ultimo && ultimo.porEnvio) {
      var envs = ultimo.env.envios, nE = envs.length;
      ultimo.colores = [C.colorSinAvance].concat(L.coloresEnvios(envs, envSel));
      try {
        for (var c = 1; c < ultimo.colores.length; c++) {
          if (ultimo.cubetas[c].length) await API.viewer.setObjectState(selector(ultimo.cubetas[c]), { color: L.rgba(ultimo.colores[c], 255) });
        }
        if (verCambios()) {
          if (cubCambio.length) await API.viewer.setObjectState(selector(cubCambio), { color: L.rgba(C.colorCambioMarca || "#C39BD3", 255) });
          if (cubAntes.length) await API.viewer.setObjectState(selector(cubAntes), { color: L.rgba(C.colorMarcaAnterior || "#8E44AD", 255) });
        }
      } catch (er) {}
    }
    pintarPanel();
  }

  function pintarLeyendaEnviado() {
    var u = ultimo, cnt = [u.cubetas[0].length, u.cubetas[1].length];
    var kg = u.cubetas.map(function (l) { return l.reduce(function (a, x) { return a + (x.peso || 0); }, 0); });
    var kT = kg[0] + kg[1], pct = function (k) { return kT ? (100 * k / kT).toFixed(1) + "%" : ""; };
    var fila = function (i) {
      return '<tr' + (cnt[i] ? "" : ' class="vacia"') + '><td><span class="sw" style="background:' + u.colores[i] + '"></span>' + u.nombres[i] +
        '</td><td class="num">' + cnt[i].toLocaleString("es-GT") + '</td><td class="num">' + ton(kg[i]) + '</td><td class="num">' + pct(kg[i]) +
        '</td><td class="accs">' + (cnt[i] ? '<button class="ico" data-sel="' + i + '" title="Seleccionar en el modelo">' + ICO_SEL +
        '</button><button class="ico" data-solo="' + i + '" title="Mostrar solo estas piezas">' + ICO_OJO + "</button>" : "") + "</td></tr>";
    };
    var html = '<div class="tit">Todo lo enviado</div>' +
      '<div class="acum"><span class="en">Enviado</span><div class="bar"><span style="width:' + (kT ? (100 * kg[1] / kT).toFixed(1) : 0) + "%;background:" + u.colores[1] +
      '"></span></div><span class="vl">' + pct(kg[1]) + " · " + ton(kg[1]) + " t · " + cnt[1] + " pzas</span></div>" +
      '<table class="ley"><thead><tr><th>Estado</th><th class="num">Pzas</th><th class="num">Ton</th><th class="num">% peso</th><th></th></tr></thead><tbody>' +
      fila(1) + fila(0) + '<tr class="tot"><td>Total en modelo</td><td class="num">' + (cnt[0] + cnt[1]).toLocaleString("es-GT") + '</td><td class="num">' + ton(kT) +
      '</td><td class="num">100%</td><td class="accs"><button class="ico" id="btnTodo" title="Volver a mostrar todo el modelo">' + ICO_OJO + "</button></td></tr></tbody></table>" +
      '<div class="nota" style="display:block">Incluye lo enviado con una marca anterior: se pinta como enviado en la marca vigente del modelo.</div>';
    html += htmlCambios(true);
    $("leyenda").innerHTML = html;
    $("encTabla").innerHTML = "<th>Marca</th><th class='num'>Pzas</th><th class='num'>Ton</th>" +
      C.etapas.map(function (e) { return "<th class='num' title='Piezas que ya pasaron por " + e.nombre + "'>" + e.nombre.slice(0, 3) + "</th>"; }).join("") + "<th></th>";
  }

  function pintarLeyenda() {
    if (ultimo && ultimo.porEnvio) return pintarLeyendaEnvio();
    if (ultimo && ultimo.soloEnv) return pintarLeyendaEnviado();
    var nombres = ["Sin avance"].concat(C.etapas.map(function (e) { return e.nombre; }));
    var colores = [C.colorSinAvance].concat(C.etapas.map(function (e) { return e.color; }));
    var cuentas = colores.map(function () { return 0; }), kgs = colores.map(function () { return 0; }), kgTot = 0, pzTot = 0;
    if (ultimo) ultimo.resumen.forEach(function (r) {
      r.rep.forEach(function (v, i) { cuentas[i] += v; kgs[i] += r.kg[i]; pzTot += v; });
      kgTot += r.kgTot;
    });
    var orden = C.etapas.map(function (e, i) { return i + 1; }).concat([0]);
    var pct = function (kg) { return kgTot ? (100 * kg / kgTot).toFixed(1) + "%" : ""; };
    var html = '<div class="tit">Estado actual de las piezas</div>' +
      '<table class="ley"><thead><tr><th>Etapa</th><th class="num">Pzas</th><th class="num">Ton</th><th class="num">% peso</th><th></th></tr></thead><tbody>' +
      orden.map(function (i) {
        var acc = ultimo && cuentas[i]
          ? '<button class="ico" data-sel="' + i + '" title="Seleccionar en el modelo las ' + cuentas[i] + ' piezas en ' + nombres[i] + '">' + ICO_SEL + "</button>" +
            '<button class="ico" data-solo="' + i + '" title="Mostrar solo las piezas en ' + nombres[i] + '">' + ICO_OJO + "</button>"
          : "";
        return '<tr' + (ultimo && !cuentas[i] ? ' class="vacia"' : "") + '><td><span class="sw" style="background:' + colores[i] + '"></span>' +
          nombres[i] + '</td><td class="num">' + (ultimo ? cuentas[i].toLocaleString("es-GT") : "") + '</td><td class="num">' +
          (ultimo ? ton(kgs[i]) : "") + '</td><td class="num">' + (ultimo ? pct(kgs[i]) : "") + '</td><td class="accs">' + acc + "</td></tr>";
      }).join("") +
      (ultimo ? '<tr class="tot"><td>Total en modelo</td><td class="num">' + pzTot.toLocaleString("es-GT") + '</td><td class="num">' + ton(kgTot) +
        '</td><td class="num">100%</td><td class="accs"><button class="ico" id="btnTodo" title="Volver a mostrar todo el modelo">' + ICO_OJO + "</button></td></tr>" : "") +
      "</tbody></table>";
    if (ultimo && kgTot > 0) {
      // lo que ya pasó por cada etapa (lo montado también se armó, pintó y despachó)
      var acum = 0, alc = [], alcPz = [], accPz = 0;
      for (var j = C.etapas.length; j >= 1; j--) { acum += kgs[j]; accPz += cuentas[j]; alc[j - 1] = acum; alcPz[j - 1] = accPz; }
      html += '<div class="tit" style="margin-top:10px">Avance acumulado <span style="font-weight:400;color:#6b7280">(lo que ya pasó por cada etapa)</span></div>' +
        C.etapas.map(function (e, i) {
          var p = 100 * alc[i] / kgTot;
          return '<div class="acum"><span class="en">' + e.nombre + '</span><div class="bar"><span style="width:' + p.toFixed(1) + "%;background:" + e.color +
            '"></span></div><span class="vl">' + p.toFixed(1) + "% · " + ton(alc[i]) + " t · " + alcPz[i] + " pzas</span></div>";
        }).join("");
    }
    html += htmlCambios();
    if (ultimo) html += '<div class="nota">' + ICO_SEL + " selecciona en el modelo · " + ICO_OJO + " muestra solo esa etapa</div>";
    $("leyenda").innerHTML = html;
    $("encTabla").innerHTML = "<th>Marca</th><th class='num'>Pzas</th><th class='num'>Ton</th>" +
      C.etapas.map(function (e) { return "<th class='num' title='Piezas que ya pasaron por " + e.nombre + "'>" + e.nombre.slice(0, 3) + "</th>"; }).join("") +
      "<th></th>";
  }

  function pintarPanel() {
    pintarLeyenda();
    pintarCardEnvio();
    if (!ultimo) return;
    var f = $("filtro").value.trim().toUpperCase();
    var colores = ultimo.colores;
    if (ultimo.porEnvio) {
      $("cuerpo").innerHTML = ultimo.resumen.filter(function (r) { return coincideFiltro(r.marca, f); })
        .map(function (r) {
          var env = r.total - r.rep[0];
          var barra = r.rep.map(function (v, i) {
            return v ? '<span style="width:' + (100 * v / r.total) + '%;background:' + colores[i] + '"></span>' : "";
          });
          barra = barra.slice(1).concat(barra[0]).join("");
          return '<tr class="click" data-m="' + r.marca + '"' + (env > 0 ? "" : ' style="color:#9ca3af"') + ' title="Envíos: ' +
            (r.envios.join(", ") || "ninguno") + '"><td>' + r.marca + etiquetaAntes(r.marca) + "</td><td class='num'>" + r.total + "</td><td class='num'>" +
            (r.kgTot ? ton(r.kgTot) : "") + "</td><td class='num'>" + (env || "") + "</td><td class='num'" +
            (r.ultimo === envSel ? " style='color:" + COLOR_ENV_SEL + ";font-weight:700'" : "") + ">" + (r.ultimo || "") +
            '</td><td><div class="barra">' + barra + "</div></td></tr>";
        }).join("");
      $("noEncontradas").innerHTML = avisoViejas(f) + (ultimo.noEnc.length
        ? '<div class="aviso">Enviadas según el archivo pero no encontradas en los modelos cargados: ' + ultimo.noEnc.join(", ") + "</div>" : "");
      return;
    }
    $("cuerpo").innerHTML = ultimo.resumen.filter(function (r) { return coincideFiltro(r.marca, f); })
      .map(function (r) {
        var alc = []; var acum = 0;
        for (var i = r.rep.length - 1; i >= 1; i--) { acum += r.rep[i]; alc[i - 1] = acum; }
        var barra = r.rep.map(function (v, i) {
          return v ? '<span style="width:' + (100 * v / r.total) + '%;background:' + colores[i] + '"></span>' : "";
        });
        barra = barra.slice(1).reverse().concat(barra[0]).join("");
        return '<tr class="click" data-m="' + r.marca + '"' + (r.total - r.rep[0] > 0 ? "" : ' style="color:#9ca3af"') + '><td>' +
          r.marca + etiquetaAntes(r.marca) + "</td><td class='num'>" + r.total + "</td><td class='num'>" + (r.kgTot ? ton(r.kgTot) : "") + "</td>" +
          alc.map(function (v) { return "<td class='num'>" + (v || "") + "</td>"; }).join("") +
          '<td><div class="barra">' + barra + "</div></td></tr>";
      }).join("");
    $("noEncontradas").innerHTML = avisoViejas(f) + (ultimo.noEnc.length
      ? '<div class="aviso">Reportadas pero no encontradas en los modelos cargados: ' + ultimo.noEnc.join(", ") + "</div>"
      : "");
  }

  async function seleccionarEtapa(i, solo) {
    if (!ultimo || !ultimo.cubetas[i].length) return;
    return seleccionarLista(ultimo.cubetas[i], solo, ultimo.nombres ? ultimo.nombres[i] : (i === 0 ? "Sin avance" : C.etapas[i - 1].nombre));
  }

  async function seleccionarLista(lista, solo, nombre) {
    if (!lista || !lista.length) return;
    var sel = selector(lista);
    try {
      if (solo) {
        // igual que "Mostrar solo los seleccionados" del visor
        var ok = false;
        try {
          ok = await API.viewer.isolateEntities(sel.modelObjectIds.map(function (g) {
            return { modelId: g.modelId, entityIds: g.objectRuntimeIds };
          }));
        } catch (e) { ok = false; }
        if (ok === false) {
          // respaldo: ocultar explícitamente todo lo demás
          var mostrar = {};
          sel.modelObjectIds.forEach(function (g) { g.objectRuntimeIds.forEach(function (id) { mostrar[g.modelId + ":" + id] = 1; }); });
          var ocultar = todosIds.map(function (g) {
            return { modelId: g.modelId, objectRuntimeIds: g.objectRuntimeIds.filter(function (id) { return !mostrar[g.modelId + ":" + id]; }) };
          }).filter(function (g) { return g.objectRuntimeIds.length; });
          if (ocultar.length) await API.viewer.setObjectState({ modelObjectIds: ocultar }, { visible: false });
          await API.viewer.setObjectState(sel, { visible: true });
        }
      }
      if (solo && ultimo.ocultas.length) await API.viewer.setObjectState(selector(ultimo.ocultas), { visible: false });
      await API.viewer.setSelection(sel, "set");
      await API.viewer.setCamera(sel, { animationTime: 400 });
      var kg = lista.reduce(function (s, x) { return s + (x.peso || 0); }, 0);
      estado((solo ? "Mostrando solo " : "Seleccionadas: ") + nombre + " · " + lista.length + " piezas · " + ton(kg) + " t");
    } catch (e) { estado("No se pudo seleccionar: " + (e.message || e), true); }
  }

  async function mostrarTodo() {
    try {
      if (todosIds.length) await API.viewer.setObjectState({ modelObjectIds: todosIds }, { visible: true });
      await API.viewer.setObjectState(undefined, { visible: "reset" });
      await aplicarFiltro();
      estado("Se muestran todos los objetos" + textoFiltro() + ".");
    } catch (e) {}
  }

  async function seleccionarMarca(m) {
    if (!indice || !indice[m]) return;
    var sel = selector(indice[m]);
    try {
      await API.viewer.setSelection(sel, "set");
      await API.viewer.setCamera(sel, { animationTime: 400 });
    } catch (e) {}
  }

  // ------------------------------------------------------------ diagnóstico
  async function diagnostico() {
    var out = $("diag");
    try {
      var sel = await API.viewer.getSelection();
      if (!sel.length || !sel[0].objectRuntimeIds || !sel[0].objectRuntimeIds.length) { out.textContent = "No hay nada seleccionado."; return; }
      var mid = sel[0].modelId, id = sel[0].objectRuntimeIds[0];
      var p = (await API.viewer.getObjectProperties(mid, [id]))[0] || {};
      var txt = "Clase: " + (p.class || "") + "\nProduct.Name: " + (p.product && p.product.name || "") +
        "\nMarca detectada: " + (L.marcaDeObjeto(p, C.propiedadesMarca) || "(ninguna)") + "\n\n";
      (p.properties || []).forEach(function (s) {
        (s.properties || []).forEach(function (q) { txt += s.name + "." + q.name + " = " + q.value + "\n"; });
      });
      try {
        var hijos = await API.viewer.getHierarchyChildren(mid, [id], 4, false);
        if (hijos && hijos.length) {
          var hp = (await API.viewer.getObjectProperties(mid, [hijos[0].id]))[0] || {};
          txt += "\n--- Primera pieza del ensamble (" + (hp.class || "") + ") ---\nProduct.Name: " + (hp.product && hp.product.name || "") +
            "\nMarca detectada: " + (L.marcaDeObjeto(hp, C.propiedadesMarca) || "(ninguna)") + "\n";
          (hp.properties || []).forEach(function (s) {
            (s.properties || []).forEach(function (q) { txt += s.name + "." + q.name + " = " + q.value + "\n"; });
          });
        }
      } catch (e) {}
      try {
        var padres = await API.viewer.getHierarchyParents(mid, [id], 4, false);
        if (padres && padres.length) {
          var pp = (await API.viewer.getObjectProperties(mid, [padres[0].id]))[0] || {};
          txt += "\n--- Ensamble padre (" + (pp.class || "") + ") ---\nProduct.Name: " + (pp.product && pp.product.name || "") +
            "\nMarca detectada: " + (L.marcaDeObjeto(pp, C.propiedadesMarca) || "(ninguna)") + "\n";
          (pp.properties || []).forEach(function (s) {
            (s.properties || []).forEach(function (q) { txt += s.name + "." + q.name + " = " + q.value + "\n"; });
          });
        }
      } catch (e) {}
      out.textContent = txt + (diagAcceso ? "\n\n" + diagAcceso : "");
    } catch (e) { out.textContent = "Error: " + (e.message || e); }
  }

  // ------------------------------------------------------------ eventos de la página
  $("fuente").addEventListener("change", function () {
    $("cajaCSV").style.display = this.value === "csv" ? "block" : "none";
    guardarLocal("fuente", this.value);
  });
  var f0 = leerLocal("fuente") || (C.clientId ? "sp" : "tc");
  $("fuente").value = f0; $("cajaCSV").style.display = f0 === "csv" ? "block" : "none";
  $("btnColorear").addEventListener("click", function () { colorear(false); });
  $("orden").addEventListener("change", function () { if (ultimo) colorear(false); });
  // botones Todas / Sin secundarios / Solo secundarios
  $("txtSec").textContent = "Secundarios: " + textoOcultables();
  function marcarFiltro(v) {
    $("filtroSec").value = v;
    Array.prototype.forEach.call(document.querySelectorAll("#grupoSec button"), function (b) { b.classList.toggle("act", b.dataset.f === v); });
  }
  var fGuard = leerLocal("filtroSec") || (leerLocal("ocultarCT") === "1" ? "sin" : "todo");
  marcarFiltro(/^(todo|sin|solo)$/.test(fGuard) ? fGuard : "todo");
  $("grupoSec").addEventListener("click", function (ev) {
    var b = ev.target.closest("button"); if (!b || b.dataset.f === $("filtroSec").value) return;
    marcarFiltro(b.dataset.f); guardarLocal("filtroSec", b.dataset.f); if (ultimo) colorear(false);
  });
  $("btnReset").addEventListener("click", quitarColores);
  $("btnDiag").addEventListener("click", diagnostico);
  $("filtro").addEventListener("input", pintarPanel);
  $("leyenda").addEventListener("click", function (ev) {
    var b = ev.target.closest("button"); if (!b) return;
    if (b.id === "btnTodo") return mostrarTodo();
    if (b.id === "btnExcelCambios") return excelCambios();
    if (b.dataset.sel !== undefined) return seleccionarEtapa(+b.dataset.sel, false);
    if (b.dataset.solo !== undefined) return seleccionarEtapa(+b.dataset.solo, true);
    if (b.dataset.gsel !== undefined) { var g = ultimo.grupos[+b.dataset.gsel]; return seleccionarLista(g.lst, false, g.nombre.replace(/<[^>]+>/g, "")); }
    if (b.dataset.ant !== undefined) return seleccionarLista(cubAntes, b.dataset.ant === "1", "avance con marca anterior");
    if (b.dataset.cmb !== undefined) return seleccionarLista(cubCambio, b.dataset.cmb === "1", "marcas que vienen de otra marca");
    if (b.dataset.gsolo !== undefined) { var g2 = ultimo.grupos[+b.dataset.gsolo]; return seleccionarLista(g2.lst, true, g2.nombre.replace(/<[^>]+>/g, "")); }
  });
  $("leyenda").addEventListener("change", function (ev) {
    if (ev.target && ev.target.id === "chkCambios") { guardarLocal("pintarCambios", ev.target.checked ? "1" : "0"); if (ultimo) colorear(false); }
  });
  $("cuerpo").addEventListener("click", function (ev) {
    var tr = ev.target.closest("tr[data-m]"); if (tr) seleccionarMarca(tr.dataset.m);
  });
  // Colorear por Etapa / Envío
  function marcarModo(v) {
    $("modoColor").value = v;
    Array.prototype.forEach.call(document.querySelectorAll("#grupoModo button"), function (b) { b.classList.toggle("act", b.dataset.m === v); });
  }
  marcarModo(/^(envio|enviado)$/.test(leerLocal("modoColor") || "") ? leerLocal("modoColor") : "etapa");
  $("grupoModo").addEventListener("click", function (ev) {
    var b = ev.target.closest("button"); if (!b || b.dataset.m === $("modoColor").value) return;
    marcarModo(b.dataset.m); guardarLocal("modoColor", b.dataset.m); verResaltar(); if (ultimo) colorear(false);
  });
  // cuadro del envío
  $("selEnvio").addEventListener("change", function () { cambiarEnvioSel(this.value); });
  function verResaltar() {}
  function listaEnvioSel() {
    if (!ultimo || !ultimo.env || !datosEnv) return [];
    return ultimo.env.cubetas[datosEnv.envios.indexOf(envSel) + 1] || [];
  }
  $("btnSelEnv").addEventListener("click", function () { seleccionarLista(listaEnvioSel(), false, "Envío " + envSel); });
  $("btnSoloEnv").addEventListener("click", function () { seleccionarLista(listaEnvioSel(), true, "Envío " + envSel); });
  $("btnTodoEnv").addEventListener("click", function () { mostrarTodo(); });
  $("cuerpoEnvio").addEventListener("click", function (ev) {
    var tr = ev.target.closest("tr[data-m]"); if (tr) seleccionarMarca(tr.dataset.m);
  });
  verResaltar();
  pintarLeyenda();
  conectar();
})();
