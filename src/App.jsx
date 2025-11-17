import { useEffect, useState } from 'react';
import './App.css';
import { parseKnimeArrayBuffer, renderWorkflowInsights } from './knimeParser';

export default function App(){
  const [file, setFile] = useState(null);
  const [maxDepth, setMaxDepth] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [html, setHtml] = useState('');

  useEffect(() => {
    window.filterNodes = function(){
      const input = document.getElementById('filter');
      if (!input) return;
      const q = (input.value || '').toLowerCase();
      const rows = document.querySelectorAll('#nodes tbody tr');
      rows.forEach(tr => {
        const text = tr.innerText.toLowerCase();
        tr.style.display = text.includes(q) ? '' : 'none';
      });
    }
  }, []);

  async function handleParse(e){
    e.preventDefault();
    setError('');
    setHtml('');
    if (!file) { setError('Please choose a .knwf file'); return; }
    try {
      setLoading(true);
      const ab = await file.arrayBuffer();
      const md = (maxDepth === '' ? Infinity : Number(maxDepth));
      const result = await parseKnimeArrayBuffer(ab, md);
      const docHtml = renderWorkflowInsights(result, file.name);
      setHtml(docHtml);
    } catch (err) {
      console.error(err);
      setError('Failed to parse workflow: ' + (err && err.message ? err.message : String(err)));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div>
      <header>
        <h1>KNIME Workflow Parser (React)</h1>
      </header>
      <p>Upload a .knwf (exported KNIME workflow) to view metadata, nodes, and connections. Parsing runs entirely in your browser.</p>
      <form className="upload" onSubmit={handleParse}>
        <div className="row">
          <label>
            Workflow file (.knwf):
            <input type="file" accept=".knwf,application/zip" onChange={e => setFile(e.target.files && e.target.files[0] ? e.target.files[0] : null)} />
          </label>
        </div>
        <div className="row">
          <label>
            Max depth for nested components:
            <input type="number" value={maxDepth} min="0" placeholder="Infinity" onChange={e => setMaxDepth(e.target.value)} />
          </label>
        </div>
        <div className="row">
          <button type="submit" disabled={loading}>{loading ? 'Parsing…' : 'Parse'}</button>
        </div>
        {error ? <div style={{ color:'#b91c1c', marginTop: 8 }}>{error}</div> : null}
      </form>
      {html ? <div style={{ marginTop: 16 }} dangerouslySetInnerHTML={{ __html: html }} /> : null}
      <footer>
        <p>Parses entirely in your browser; your file is not uploaded to a server.</p>
      </footer>
    </div>
  );
}
