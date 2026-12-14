import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api, type SiteView } from '../api';
import { SiteFiles } from './SiteFiles';

/** Page « Fichiers » : le gestionnaire de fichiers d'un site, accessible sans passer par la fiche du site. */
export default function FilesPage() {
  const [sites, setSites] = useState<SiteView[] | null>(null);
  const [params, setParams] = useSearchParams();
  useEffect(() => { api<SiteView[]>('/sites').then(setSites).catch(() => setSites([])); }, []);
  const id = Number(params.get('site')) || sites?.[0]?.id;
  const site = sites?.find((s) => s.id === id);
  return (
    <>
      <div className="topbar">
        <div><h1>Fichiers</h1><div className="sub">Parcourir, envoyer, éditer, télécharger les fichiers d’un site — sans quitter le navigateur</div></div>
        {sites && sites.length > 0 && (
          <label className="actions" style={{ gap: 8 }}>Site
            <select value={id ?? ''} onChange={(e) => setParams({ site: e.target.value })} style={{ width: 'auto', minWidth: 240 }}>
              {sites.map((s) => <option key={s.id} value={s.id}>{s.domain}</option>)}
            </select>
          </label>
        )}
      </div>
      {sites === null ? <div className="empty">Chargement…</div>
        : !site ? <div className="card empty">Aucun site : créez-en un dans « Sites web ».</div>
        : <>
            <div className="sub mono" style={{ color: 'var(--muted)', marginBottom: 10 }}>{site.root_dir}</div>
            <SiteFiles key={site.id} siteId={site.id} />
          </>}
    </>
  );
}
