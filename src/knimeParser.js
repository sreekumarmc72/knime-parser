import JSZip from 'jszip';

function coerceByType(val, type) {
  if (val === undefined || val === null) return val;
  switch ((type || '').toLowerCase()) {
    case 'xboolean': return String(val).toLowerCase() === 'true';
    case 'xint':
    case 'xlong': return Number.parseInt(val, 10);
    case 'xdouble':
    case 'xfloat': return Number.parseFloat(val);
    case 'xstring':
    default: return typeof val === 'string' ? val : String(val);
  }
}
const toArray = (x) => (x === undefined || x === null) ? [] : (Array.isArray(x) ? x : [x]);

export function parseKnimeConfigXml(xmlText) {
  const dom = new DOMParser().parseFromString(xmlText, 'application/xml');
  const parseError = dom.querySelector('parsererror');
  if (parseError) throw new Error('Invalid XML: ' + parseError.textContent);
  let rootConfig = dom.querySelector('config');
  if (!rootConfig) return {};
  function visitConfigNode(node) {
    const obj = {};
    node.querySelectorAll(':scope > entry').forEach(e => {
      const key = e.getAttribute('key');
      if (key == null) return;
      const type = e.getAttribute('type');
      const value = e.getAttribute('value');
      obj[key] = coerceByType(value, type);
    });
    node.querySelectorAll(':scope > config').forEach(c => {
      const key = c.getAttribute('key');
      if (!key) return;
      obj[key] = visitConfigNode(c);
    });
    return obj;
  }
  return visitConfigNode(rootConfig);
}

export function getFirstKey(obj, candidates) {
  for (const k of candidates) { if (obj && Object.prototype.hasOwnProperty.call(obj, k)) return obj[k]; }
  return undefined;
}
export function getFirstKeyDeep(obj, candidates) {
  const stack = [obj];
  const seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    for (const k of candidates) { if (Object.prototype.hasOwnProperty.call(cur, k)) return cur[k]; }
    for (const v of Object.values(cur)) { if (v && typeof v === 'object') stack.push(v); }
  }
  return undefined;
}
export function findConnectionsDeep(obj) {
  const results = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    const keys = Object.keys(node);
    const has = (n) => keys.some(k => k.toLowerCase() === n.toLowerCase());
    const get = (n) => { const k = keys.find(k => k.toLowerCase() === n.toLowerCase()); return k ? node[k] : undefined; };
    if ((has('sourceID') && has('destID')) || (has('sourceNode') && has('destNode'))) {
      const sourceID = get('sourceID') ?? get('sourceNode') ?? get('fromNode');
      const destID = get('destID') ?? get('destNode') ?? get('toNode');
      const sourcePort = get('sourcePort') ?? get('fromPort') ?? get('sourcePortIndex');
      const destPort = get('destPort') ?? get('toPort') ?? get('destPortIndex');
      results.push({ sourceID, destID, sourcePort, destPort });
    }
    for (const v of Object.values(node)) { if (v && typeof v === 'object') walk(v); }
  }
  walk(obj);
  const unique = [];
  const seen = new Set();
  for (const c of results) {
    const key = `${c.sourceID}|${c.sourcePort}|${c.destID}|${c.destPort}`;
    if (!seen.has(key)) { seen.add(key); unique.push(c); }
  }
  return unique;
}

function zipNormalize(p) { return (!p ? '' : String(p).replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\//, '').replace(/\/\.$/, '')); }

class ZipFSBrowser {
  constructor(zip) {
    this.zip = zip;
    this.map = new Map();
    Object.keys(zip.files).forEach(name => { this.map.set(zipNormalize(name), zip.files[name]); });
  }
  async exists(p) {
    p = zipNormalize(p);
    if (this.map.has(p)) return true;
    const prefix = p.endsWith('/') ? p : p + '/';
    for (const k of this.map.keys()) { if (k.startsWith(prefix)) return true; }
    return false;
  }
  async readText(p, encoding = 'utf8') {
    p = zipNormalize(p);
    const e = this.map.get(p);
    if (!e) throw new Error('ZipFS: File not found: ' + p);
    return await e.async('string');
  }
  async listDirs(dir = '') {
    dir = zipNormalize(dir);
    const prefix = dir ? dir.replace(/\/$/, '') + '/' : '';
    const resultSet = new Set();
    for (const k of this.map.keys()) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      const seg = rest.split('/')[0];
      if (seg && rest.includes('/')) resultSet.add(seg);
    }
    return Array.from(resultSet).sort();
  }
}

export async function parseNodeSettings(fsLike, nodeDir, options) {
  const settingsPath = (nodeDir ? nodeDir.replace(/\/$/, '') + '/' : '') + 'settings.xml';
  if (!(await fsLike.exists(settingsPath))) return null;
  const xml = await fsLike.readText(settingsPath);
  const obj = parseKnimeConfigXml(xml);

  const label = getFirstKeyDeep(obj, ['node_name', 'name', 'label', 'NodeName', 'custom_name']);
  const factory = getFirstKeyDeep(obj, ['factory', 'node_factory', 'factory-class', 'node_factory_class', 'factoryClass', 'node_factory_id']);
  const bundle = getFirstKeyDeep(obj, ['bundle', 'plugin', 'bundle_symbolic_name', 'factory-bundle-symbolic-name']);
  const version = getFirstKeyDeep(obj, ['version', 'factory-version', 'bundle_version']);
  const model = getFirstKey(obj, ['model']) ?? getFirstKeyDeep(obj, ['model']);
  const idMatch = /^(node_|metanode_|component_)?(\d+)$/i.exec((nodeDir || '').split('/').pop() || '');
  const id = idMatch ? Number(idMatch[2]) : undefined;

  const node = { id, dir: nodeDir, name: label, factory, bundle, version, parameters: model };

  const subWfPath = (nodeDir ? nodeDir.replace(/\/$/, '') + '/' : '') + 'workflow.knime';
  if (await fsLike.exists(subWfPath)) {
    const depth = options && typeof options.depth === 'number' ? options.depth : 0;
    const maxDepth = options && typeof options.maxDepth === 'number' ? options.maxDepth : Infinity;
    if (depth < maxDepth) {
      node.subWorkflow = await parseWorkflow(fsLike, nodeDir, { ...options, depth: depth + 1 });
    } else {
      node.subWorkflow = { truncated: true };
    }
  }
  return node;
}

export async function parseWorkflow(fsLike, rootDir = '', options = { depth: 0, maxDepth: Infinity }) {
  const wfPath = (rootDir ? rootDir.replace(/\/$/, '') + '/' : '') + 'workflow.knime';
  if (!(await fsLike.exists(wfPath))) throw new Error('workflow.knime not found at ' + wfPath);
  const xml = await fsLike.readText(wfPath);
  const wfObj = parseKnimeConfigXml(xml);

  const meta = {
    name: getFirstKeyDeep(wfObj, ['name', 'workflow_name', 'knime.workflow.name']),
    created: getFirstKeyDeep(wfObj, ['created', 'creation_date']),
    modified: getFirstKeyDeep(wfObj, ['modified', 'modification_date']),
    knimeVersion: getFirstKeyDeep(wfObj, ['knime.version', 'knimeVersion', 'version']),
    layout: getFirstKey(wfObj, ['uiSettings', 'layout', 'view']) || undefined,
  };

  const childDirs = await fsLike.listDirs(rootDir);
  const nodes = [];
  for (const d of childDirs) {
    if (['data', 'metainfo', 'bin', '.metadata'].includes(d)) continue;
    const full = rootDir ? (rootDir.replace(/\/$/, '') + '/' + d) : d;
    const node = await parseNodeSettings(fsLike, full, options);
    if (node) nodes.push(node);
  }

  const connections = findConnectionsDeep(wfObj);
  return { metadata: meta, nodes, connections };
}

export async function parseKnimeArrayBuffer(arrayBuffer, maxDepth = Infinity) {
  const zip = await JSZip.loadAsync(arrayBuffer);
  const fsLike = new ZipFSBrowser(zip);
  let root = '';
  async function existsWorkflow(dir) { return await fsLike.exists((dir ? dir.replace(/\/$/, '') + '/' : '') + 'workflow.knime'); }
  if (!(await existsWorkflow(root))) {
    const roots = await fsLike.listDirs('');
    for (const d of roots) {
      if (await existsWorkflow(d)) { root = d; break; }
    }
  }
  return parseWorkflow(fsLike, root, { depth: 0, maxDepth });
}

export function simpleType(factory) {
  if (!factory) return 'Unknown';
  const parts = String(factory).split('.');
  return parts[parts.length - 1] || String(factory);
}
export function flattenParams(params, limit = 8) {
  if (!params || typeof params !== 'object') return '';
  const entries = Object.entries(params).slice(0, limit);
  const kv = entries.map(([k, v]) => {
    if (v && typeof v === 'object') {
      if (Array.isArray(v)) return `${k}=[${v.length} items]`;
      return `${k}={...}`;
    }
    return `${k}=${v}`;
  });
  const more = Object.keys(params).length > limit ? `, …` : '';
  return kv.join(', ') + more;
}
export function analyzeWorkflow(wf) {
  const nodes = Array.isArray(wf.nodes) ? wf.nodes : [];
  const conns = Array.isArray(wf.connections) ? wf.connections : [];
  const inDeg = new Map();
  const outDeg = new Map();
  const idSet = new Set();
  for (const n of nodes) if (typeof n.id === 'number') idSet.add(n.id);
  for (const id of idSet) { inDeg.set(id, 0); outDeg.set(id, 0); }
  for (const c of conns) {
    const s = Number(c.sourceID);
    const d = Number(c.destID);
    if (!Number.isNaN(s)) outDeg.set(s, (outDeg.get(s) || 0) + 1);
    if (!Number.isNaN(d)) inDeg.set(d, (inDeg.get(d) || 0) + 1);
  }
  const typeCounts = new Map();
  let components = 0;
  for (const n of nodes) {
    const t = simpleType(n.factory);
    typeCounts.set(t, (typeCounts.get(t) || 0) + 1);
    if (n.subWorkflow && n.subWorkflow.nodes) components++;
  }
  let starts = 0, sinks = 0, isolated = 0;
  for (const n of nodes) {
    const id = n.id;
    const indeg = (id !== undefined) ? (inDeg.get(id) || 0) : 0;
    const outdeg = (id !== undefined) ? (outDeg.get(id) || 0) : 0;
    if (indeg === 0 && outdeg > 0) starts++;
    if (indeg > 0 && outdeg === 0) sinks++;
    if (indeg === 0 && outdeg === 0) isolated++;
  }
  return { inDeg, outDeg, typeCounts, components, starts, sinks, isolated };
}
export function escapeHtml(s) {
  return String(s).replace(/[&<>\u2028\u2029]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\u2028': '\u2028', '\u2029': '\u2029' }[c] || c));
}
export function renderTypeCounts(typeCounts) {
  const entries = Array.from(typeCounts.entries()).sort((a,b) => b[1]-a[1]);
  if (!entries.length) return '<em>No nodes</em>';
  return `<ul>${entries.map(([t,c]) => `<li><span class="badge">${c}</span> ${escapeHtml(t)}</li>`).join('')}</ul>`;
}
export function renderNodesTable(nodes, inDeg, outDeg) {
  const rows = (nodes || []).map(n => {
    const id = (n.id !== undefined && n.id !== null) ? n.id : '';
    const name = n.name ? escapeHtml(String(n.name)) : '(unnamed)';
    const t = escapeHtml(simpleType(n.factory));
    const indeg = (typeof n.id === 'number') ? (inDeg.get(n.id) || 0) : 0;
    const outdeg = (typeof n.id === 'number') ? (outDeg.get(n.id) || 0) : 0;
    const bundle = n.bundle ? escapeHtml(String(n.bundle)) : '';
    const version = n.version ? escapeHtml(String(n.version)) : '';
    const params = n.parameters ? escapeHtml(flattenParams(n.parameters)) : '';
    const compBadge = n.subWorkflow && n.subWorkflow.nodes ? '<span class="tag">component</span>' : '';
    return `<tr>
      <td class="num">${id}</td>
      <td>${name} ${compBadge}</td>
      <td>${t}</td>
      <td class="num">${indeg}</td>
      <td class="num">${outdeg}</td>
      <td>${bundle}</td>
      <td>${version}</td>
      <td class="params">${params}</td>
    </tr>`;
  }).join('');

  return `<div class="table-wrap">
    <input id="filter" type="search" placeholder="Filter nodes by name/type/bundle…" oninput="filterNodes()" />
    <table id="nodes"><thead><tr>
      <th>ID</th><th>Name</th><th>Type</th><th>In</th><th>Out</th><th>Bundle</th><th>Version</th><th>Parameters (preview)</th>
    </tr></thead><tbody>${rows}</tbody></table>
  </div>`;
}
export function renderConnections(conns) {
  if (!conns || !conns.length) return '<em>No connections</em>';
  const rows = conns.map(c => `<tr>
    <td class="num">${escapeHtml(String(c.sourceID ?? ''))}</td>
    <td class="num">${escapeHtml(String(c.sourcePort ?? ''))}</td>
    <td class="num">${escapeHtml(String(c.destID ?? ''))}</td>
    <td class="num">${escapeHtml(String(c.destPort ?? ''))}</td>
  </tr>`).join('');
  return `<div class="table-wrap"><table><thead><tr>
    <th>Source ID</th><th>Source Port</th><th>Dest ID</th><th>Dest Port</th>
  </tr></thead><tbody>${rows}</tbody></table></div>`;
}

function extractTableInfoFromParams(params) {
  const result = { columns: null, sample: null, relationships: [] };
  if (!params || typeof params !== 'object') return result;

  const shortType = (t) => { const last = String(t || '').split('.').pop(); return last.replace(/Cell$/,''); };
  const isColObj = (o) => o && typeof o === 'object' && ('name' in o) && (('type' in o) || ('datatype' in o) || ('class' in o));
  const colType = (o) => shortType((o && (o.type || o.datatype || o.class)) || '');

  function tryColumns(value) {
    if (Array.isArray(value) && value.length && value.every(isColObj)) {
      return value.map(v => ({ name: String(v.name), type: colType(v) }));
    }
    if (value && typeof value === 'object' && Array.isArray(value.columns) && value.columns.length && value.columns.every(isColObj)) {
      return value.columns.map(v => ({ name: String(v.name), type: colType(v) }));
    }
    if (value && typeof value === 'object') {
      const keys = Object.keys(value).filter(k => /^\d+$/.test(k));
      if (keys.length) {
        const cols = keys.map(k => value[k]).filter(v => v && typeof v === 'object' && 'name' in v).map(v => ({ name: String(v.name), type: colType(v) }));
        if (cols.length) return cols;
      }
      const names = Array.isArray(value.names) ? value.names : Array.isArray(value.columnNames) ? value.columnNames : null;
      const types = Array.isArray(value.types) ? value.types : Array.isArray(value.columnTypes) ? value.columnTypes : null;
      if (names && names.length) {
        const cols = names.map((n, i) => ({ name: String(n), type: shortType(types && types[i]) }));
        return cols;
      }
      if (Array.isArray(value) && value.length && typeof value[0] === 'string') {
        return value.map(n => ({ name: String(n), type: '' }));
      }
    }
    return null;
  }

  function collectRelationships(obj) {
    const keys = Object.keys(obj);
    const lc = keys.find(k => /^(left.*(col|key)|input1.*(col|key))$/i.test(k));
    const rc = keys.find(k => /^(right.*(col|key)|input2.*(col|key))$/i.test(k));
    if (lc && rc && typeof obj[lc] === 'string' && typeof obj[rc] === 'string') {
      result.relationships.push({ left: obj[lc], right: obj[rc] });
    }
  }

  const stack = [params];
  const visited = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || visited.has(cur)) continue;
    visited.add(cur);

    if (!result.columns) {
      const cols = tryColumns(cur);
      if (cols) result.columns = cols;
    }
    if (!result.sample) {
      if (Array.isArray(cur) && cur.length) {
        if (typeof cur[0] === 'object') { result.sample = cur.slice(0, 5).map(r => ({ ...r })); }
      } else if (cur && typeof cur === 'object') {
        for (const k of ['rows', 'data', 'table', 'values']) {
          const val = cur[k];
          if (Array.isArray(val) && val.length) {
            if (typeof val[0] === 'object') { result.sample = val.slice(0, 5).map(r => ({ ...r })); break; }
          }
        }
      }
    }
    if (cur && typeof cur === 'object') collectRelationships(cur);
    for (const v of Object.values(cur)) if (v && typeof v === 'object') stack.push(v);
  }
  if (!result.columns && Array.isArray(result.sample) && result.sample.length && typeof result.sample[0] === 'object') {
    const keys = Object.keys(result.sample[0]);
    if (keys.length) { result.columns = keys.map(k => ({ name: k, type: '' })); }
  }
  return result;
}

export function renderTableInfos(nodes, conns) {
  const getNodeById = (id) => {
    const num = Number(id);
    const list = nodes || [];
    let node = list.find(n => typeof n.id === 'number' && n.id === num);
    if (node) return node;
    for (const n of list) {
      const dir = String(n.dir || '');
      const m = /#\s*(\d+)|(\((\d+)\))/.exec(dir);
      const found = m ? Number(m[1] || m[3]) : NaN;
      if (!Number.isNaN(found) && found === num) return n;
    }
    return undefined;
  };
  const incomingIndex = new Map();
  for (const c of (conns || [])) {
    const destID = Number(c.destID);
    const destPort = Number(c.destPort);
    if (Number.isNaN(destID) || Number.isNaN(destPort)) continue;
    const arr = incomingIndex.get(destID) || [];
    arr.push({ port: destPort, sourceID: Number(c.sourceID) });
    incomingIndex.set(destID, arr);
  }
  function extractExcelHintsFromParams(params) {
    const res = { sheet: undefined, table: undefined, range: undefined, header: undefined };
    if (!params || typeof params !== 'object') return res;
    const stack = [params];
    const seen = new Set();
    while (stack.length) {
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
      seen.add(cur);
      for (const [k, v] of Object.entries(cur)) {
        const key = k.toLowerCase();
        if (v == null) continue;
        if (!res.sheet && /^(sheet|worksheet|selectedsheet|sheet_name)$/i.test(key)) res.sheet = String(v);
        if (!res.table && /^(table|table_name|selected_table)$/i.test(key)) res.table = String(v);
        if (!res.range && /^(range|selectedrange|area)$/i.test(key)) res.range = String(v);
        if (res.header === undefined && /^(hascolumnheaders|readcolumnheaders|column_headers)$/i.test(key)) res.header = String(v);
        if (v && typeof v === 'object') stack.push(v);
      }
    }
    return res;
  }
  function findFirstStringByKeys(obj, regexList) {
    const stack = [obj];
    const seen = new Set();
    while (stack.length) {
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
      seen.add(cur);
      for (const [k, v] of Object.entries(cur)) {
        if (v == null) continue;
        if (typeof v === 'string' && regexList.some(rx => rx.test(k))) return v;
        if (typeof v === 'object') stack.push(v);
      }
    }
    return undefined;
  }
  function getDatasetNameFromNode(node) {
    if (!node || !node.parameters) return '';
    const excel = extractExcelHintsFromParams(node.parameters);
    if (excel && (excel.table || excel.sheet)) {
      const base = excel.table || excel.sheet;
      const withRange = excel.range ? `${base} [${excel.range}]` : base;
      return withRange;
    }
    const table = findFirstStringByKeys(node.parameters, [/^table(name)?$/i, /^targettable$/i, /^dbtable$/i]);
    const schema = findFirstStringByKeys(node.parameters, [/^schema$/i, /^dbschema$/i]);
    if (table) return schema ? `${schema}.${table}` : table;
    const file = findFirstStringByKeys(node.parameters, [/^(path|file|filename|url|uri)$/i]);
    if (file) { try { return file.split(/[\\/]/).pop(); } catch { return file; } }
    return node.name || '';
  }
  function extractJoinerDetailsFromParams(params) {
    const res = { type: undefined, leftKeys: [], rightKeys: [], includeUnmatchedLeft: undefined, includeUnmatchedRight: undefined, leftSuffix: undefined, rightSuffix: undefined };
    if (!params || typeof params !== 'object') return res;
    const pushMany = (arr, val) => {
      if (!val && val !== 0) return;
      if (Array.isArray(val)) { for (const v of val) pushMany(arr, v); }
      else if (typeof val === 'object') {
        const keys = Object.keys(val).filter(k => /^\d+$/.test(k));
        if (keys.length) { for (const k of keys) pushMany(arr, val[k]); }
        else if (Array.isArray(val.keys)) { pushMany(arr, val.keys); }
        else if ('name' in val && typeof val.name === 'string') { arr.push(String(val.name)); }
      } else { arr.push(String(val)); }
    };
    const stack = [params];
    const seen = new Set();
    while (stack.length) {
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
      seen.add(cur);
      for (const [k, v] of Object.entries(cur)) {
        const kl = k.toLowerCase();
        if (v == null) continue;
        if (typeof v === 'object') {
          const leftObj = v.leftTableColumnV2 || v.leftTableColumn || v.leftColumn || v.input1Column;
          const rightObj = v.rightTableColumnV2 || v.rightTableColumn || v.rightColumn || v.input2Column;
          const leftChoice = leftObj && (leftObj.regularChoice || leftObj.name || (typeof leftObj === 'string' ? leftObj : undefined));
          const rightChoice = rightObj && (rightObj.regularChoice || rightObj.name || (typeof rightObj === 'string' ? rightObj : undefined));
          if (leftChoice) res.leftKeys.push(String(leftChoice));
          if (rightChoice) res.rightKeys.push(String(rightChoice));
        }
        if (/^(left|input1).*?(keys?|cols?|columns?)$/.test(kl)) pushMany(res.leftKeys, v);
        if (/^(right|input2).*?(keys?|cols?|columns?)$/.test(kl)) pushMany(res.rightKeys, v);
        if (/^(join.*(mode|type)|joinmode)$/.test(kl) && typeof v === 'string') {
          const val = String(v).toUpperCase();
          if (/INNER|LEFT|RIGHT|FULL/.test(val)) res.type = val.includes('INNER') ? 'INNER' : val.includes('FULL') ? 'FULL OUTER' : val.includes('LEFT') ? 'LEFT OUTER' : 'RIGHT OUTER';
        }
        if (/include.*unmatched.*left/.test(kl) && typeof v !== 'object') res.includeUnmatchedLeft = String(v);
        if (/include.*unmatched.*right/.test(kl) && typeof v !== 'object') res.includeUnmatchedRight = String(v);
        if (/(left.*suffix|suffix.*left)/.test(kl) && typeof v !== 'object') res.leftSuffix = String(v);
        if (/(right.*suffix|suffix.*right)/.test(kl) && typeof v !== 'object') res.rightSuffix = String(v);
        if (typeof v === 'object') stack.push(v);
      }
    }
    if (!res.type) {
      const l = String(res.includeUnmatchedLeft || '').toLowerCase() === 'true';
      const r = String(res.includeUnmatchedRight || '').toLowerCase() === 'true';
      if (l && r) res.type = 'FULL OUTER';
      else if (l && !r) res.type = 'LEFT OUTER';
      else if (!l && r) res.type = 'RIGHT OUTER';
      else if (!l && !r) res.type = 'INNER';
    }
    res.leftKeys = Array.from(new Set(res.leftKeys)).filter(Boolean);
    res.rightKeys = Array.from(new Set(res.rightKeys)).filter(Boolean);
    return res;
  }

  const blocks = [];
  for (const n of (nodes || [])) {
  const info = extractTableInfoFromParams(n.parameters);
  const hasCols = info.columns && info.columns.length;
  const hasSample = info.sample && info.sample.length;
  const hasRel = info.relationships && info.relationships.length;
  const isExcel = /excel/i.test(String(n.factory || '')) || /excel/i.test(String(n.name || ''));
  const excel = isExcel ? extractExcelHintsFromParams(n.parameters) : null;
  const hasExcel = excel && Object.keys(excel).some(k => excel[k] !== undefined);
  const isJoiner = /joiner/i.test(String(n.factory || '')) || /joiner/i.test(String(n.name || ''));
  const join = isJoiner ? extractJoinerDetailsFromParams(n.parameters) : null;
  const hasJoin = join && (join.type || (join.leftKeys && join.leftKeys.length) || (join.rightKeys && join.rightKeys.length));
  const dataset = getDatasetNameFromNode(n);
  const hasDataset = !!dataset;
  
  console.log(`Node ${n.id ?? ''}: ${n.name || '(unnamed)'} (${simpleType(n.factory)})`);
  console.log('Extracted info:', { hasCols, hasSample, hasRel, hasExcel, hasJoin, hasDataset });
  console.log('Columns:', info.columns);
  console.log('Sample:', info.sample);
  console.log('Relationships:', info.relationships);
  console.log('Excel hints:', excel);
  console.log('Join details:', join);
  console.log('Dataset:', dataset);
  
  let leftNode, rightNode;
  if (isJoiner) {
  let joinId = (typeof n.id === 'number') ? n.id : undefined;
  if (joinId === undefined) {
  const src = String(n.dir || n.name || '');
  const m = /#\s*(\d+)/.exec(src) || /(\((\d+)\))/.exec(src);
  if (m) joinId = Number(m[1] || m[2]);
  }
  if (joinId !== undefined) {
  const incoming = (incomingIndex.get(joinId) || []).slice().sort((a, b) => a.port - b.port);
  leftNode = getNodeById((incoming[0] || {}).sourceID);
  rightNode = getNodeById((incoming[1] || {}).sourceID);
  }
  }
  
  if (!hasCols && !hasSample && !hasRel && !hasExcel && !hasJoin && !hasDataset) {
  console.log('Skipping node due to no extractable table info');
  continue;
  }
  
  const colsTable = hasCols ? `<div class="table-wrap"><table><thead><tr><th>#</th><th>Name</th><th>Type</th></tr></thead><tbody>
  ${info.columns.map((c,i) => `<tr><td class="num">${i+1}</td><td>${escapeHtml(String(c.name))}</td><td>${escapeHtml(String(c.type||''))}</td></tr>`).join('')}
  </tbody></table></div>` : '';
  
  let sampleTable = '';
  if (hasSample) {
  const headers = info.columns && info.columns.length ? info.columns.map(c=>c.name) : Array.from(new Set(info.sample.flatMap(r => Object.keys(r))));
  const headHtml = headers.map(h => `<th>${escapeHtml(String(h))}</th>`).join('');
  const bodyHtml = info.sample.map(r => `<tr>${headers.map(h => `<td>${escapeHtml(String(r[h] ?? ''))}</td>`).join('')}</tr>`).join('');
  sampleTable = `<div class="table-wrap"><table><thead><tr>${headHtml}</tr></thead><tbody>${bodyHtml}</tbody></table></div>`;
  }
  
  const relList = hasRel ? `<ul>${info.relationships.map(rel => `<li>${escapeHtml(String(rel.left))} ⇄ ${escapeHtml(String(rel.right))}</li>`).join('')}</ul>` : '';
  
  const excelLis = [];
  if (excel && excel.sheet && excel.sheet !== '') excelLis.push(`<li><strong>Sheet</strong> ${escapeHtml(excel.sheet)}</li>`);
  if (excel && excel.table && excel.table !== '') excelLis.push(`<li><strong>Table</strong> ${escapeHtml(excel.table)}</li>`);
  if (excel && excel.range && excel.range !== '') excelLis.push(`<li><strong>Range</strong> ${escapeHtml(excel.range)}</li>`);
  if (excel && excel.header !== undefined) excelLis.push(`<li><strong>Has headers</strong> ${escapeHtml(String(excel.header))}</li>`);
  const excelDetails = excelLis.length ? `<ul class="stats">${excelLis.join('')}</ul>` : '';
  
  const leftLabel = leftNode ? `Node ${leftNode.id}: ${escapeHtml(leftNode.name || '(unnamed)')} (${escapeHtml(simpleType(leftNode.factory))})` : '';
  const rightLabel = rightNode ? `Node ${rightNode.id}: ${escapeHtml(rightNode.name || '(unnamed)')} (${escapeHtml(simpleType(rightNode.factory))})` : '';
  const leftDataset = leftNode ? getDatasetNameFromNode(leftNode) : '';
  const rightDataset = rightNode ? getDatasetNameFromNode(rightNode) : '';
  
  let pairsHtml = '';
  if (hasJoin && join.leftKeys && join.rightKeys && join.leftKeys.length && join.rightKeys.length) {
  const m = Math.min(join.leftKeys.length, join.rightKeys.length);
  const rows = [];
  for (let i = 0; i < m; i++) {
  rows.push(`<tr><td>${escapeHtml(String(join.leftKeys[i]))}</td><td>⇄</td><td>${escapeHtml(String(join.rightKeys[i]))}</td></tr>`);
  }
  pairsHtml = `<div class="table-wrap"><table><thead><tr><th>Left column</th><th></th><th>Right column</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
  }
  
  const joinDetails = hasJoin ? `<ul class="stats">${[
  join.type ? `<li><strong>Join type</strong> ${escapeHtml(join.type)}</li>` : '',
  leftLabel ? `<li><strong>Left table</strong> ${leftLabel}</li>` : '',
  leftDataset ? `<li><strong>Left dataset</strong> ${escapeHtml(leftDataset)}</li>` : '',
  rightLabel ? `<li><strong>Right table</strong> ${rightLabel}</li>` : '',
  rightDataset ? `<li><strong>Right dataset</strong> ${escapeHtml(rightDataset)}</li>` : '',
  join.leftKeys && join.leftKeys.length ? `<li><strong>Left keys</strong> ${escapeHtml(join.leftKeys.join(', '))}</li>` : '',
  join.rightKeys && join.rightKeys.length ? `<li><strong>Right keys</strong> ${escapeHtml(join.rightKeys.join(', '))}</li>` : '',
  (join.leftSuffix !== undefined) ? `<li><strong>Left suffix</strong> ${escapeHtml(String(join.leftSuffix))}</li>` : '',
  (join.rightSuffix !== undefined) ? `<li><strong>Right suffix</strong> ${escapeHtml(String(join.rightSuffix))}</li>` : '',
  (join.includeUnmatchedLeft !== undefined) ? `<li><strong>Include unmatched left</strong> ${escapeHtml(String(join.includeUnmatchedLeft))}</li>` : '',
  (join.includeUnmatchedRight !== undefined) ? `<li><strong>Include unmatched right</strong> ${escapeHtml(String(join.includeUnmatchedRight))}</li>` : '',
  ].filter(Boolean).join('')}</ul>${pairsHtml}` : '';
  
  blocks.push(`<details>
  <summary>Node ${n.id ?? ''}: ${escapeHtml(n.name || '(unnamed)')} <span class="tag">${escapeHtml(simpleType(n.factory))}</span></summary>
  ${hasDataset ? `<h4>Dataset</h4><p>${escapeHtml(dataset)}</p>` : ''}
  ${hasExcel ? `<h4>Excel details</h4>${excelDetails}` : ''}
  ${hasJoin ? `<h4>Join details</h4>${joinDetails}` : ''}
  ${hasCols ? `<h4>Columns</h4>${colsTable}` : ''}
  ${hasRel ? `<h4>Relationships</h4>${relList}` : ''}
  ${hasSample ? `<h4>Sample data</h4>${sampleTable}` : ''}
  </details>`);
  }
  return blocks.join('');
  }

export function renderWorkflowSection(wf, depth = 0) {
  const nodes = wf.nodes || [];
  const conns = wf.connections || [];
  const meta = wf.metadata || {};
  const { inDeg, outDeg, typeCounts, components, starts, sinks, isolated } = analyzeWorkflow(wf);
  const title = meta.name ? escapeHtml(String(meta.name)) : `Workflow`;

  const compSections = nodes
    .filter(n => n && n.subWorkflow && n.subWorkflow.nodes)
    .map(n => `<details class="component" open>
      <summary>Component: ${escapeHtml(n.name || '(unnamed)')} (Node ${n.id ?? ''})</summary>
      ${renderWorkflowSection(n.subWorkflow, depth + 1)}
    </details>`).join('');

  const tableInfosHtml = renderTableInfos(nodes, conns);
  return `
  <section class="wf wf-depth-${depth}">
    <h2>${title}${depth > 0 ? ` <span class=\"tag\">nested</span>` : ''}</h2>
    <div class="grid-2">
      <div>
        <h3>Overview</h3>
        <ul class="stats">
          <li><strong>Nodes</strong> <span class="badge">${nodes.length}</span></li>
          <li><strong>Connections</strong> <span class="badge">${conns.length}</span></li>
          <li><strong>Components</strong> <span class="badge">${components}</span></li>
          <li><strong>KNIME version</strong> ${escapeHtml(String(meta.knimeVersion || ''))}</li>
          <li><strong>Created</strong> ${escapeHtml(String(meta.created || ''))}</li>
          <li><strong>Modified</strong> ${escapeHtml(String(meta.modified || ''))}</li>
        </ul>
      </div>
      <div>
        <h3>Node types</h3>
        ${renderTypeCounts(typeCounts)}
        <h3>Graph stats</h3>
        <ul class="stats">
          <li><strong>Start nodes (in=0, out>0)</strong> <span class="badge">${starts}</span></li>
          <li><strong>Sink nodes (in>0, out=0)</strong> <span class="badge">${sinks}</span></li>
          <li><strong>Isolated nodes</strong> <span class="badge">${isolated}</span></li>
        </ul>
      </div>
    </div>
    <h3>Nodes</h3>
    ${renderNodesTable(nodes, inDeg, outDeg)}
    ${tableInfosHtml ? `<h3>Table information</h3>${tableInfosHtml}` : ''}
    <h3>Connections</h3>
    ${renderConnections(conns)}
    ${compSections ? `<h3>Nested components</h3>${compSections}` : ''}
  </section>`;
}

export function renderWorkflowInsights(result, filename) {
  const body = renderWorkflowSection(result, 0);
  const safeName = escapeHtml(String(filename || ''));
  return `
    <div>
      <header>
        <h1>KNIME Workflow Insights</h1>
        <div class="actions"><a href="#" onclick="location.reload()">Upload another</a></div>
      </header>
      <div class="file">File: <strong>${safeName}</strong></div>
      ${body}
      <details>
        <summary>Show raw JSON</summary>
        <pre class="json">${escapeHtml(JSON.stringify(result, null, 2))}</pre>
      </details>
    </div>
  `;
}
