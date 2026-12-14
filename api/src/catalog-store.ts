import type { DB } from './db.js';
import type { CatalogTemplate } from './catalog.js';

/** Custom templates the user added through Add app. Built-in ones live in catalog-data.ts and never reach this table. */

export function listUserTemplates(db: DB): CatalogTemplate[] {
  const rows = db.prepare('SELECT template_json FROM catalog_templates ORDER BY updated_at DESC').all() as { template_json: string }[];
  const out: CatalogTemplate[] = [];
  for (const r of rows) {
    try {
      const t = JSON.parse(r.template_json) as CatalogTemplate;
      if (t && typeof t.id === 'string' && typeof t.name === 'string') out.push(t);
    } catch { /* a broken row is skipped rather than taking the catalog down */ }
  }
  return out;
}

export function getUserTemplate(db: DB, id: string): CatalogTemplate | null {
  const r = db.prepare('SELECT template_json FROM catalog_templates WHERE id = ?').get(id) as { template_json: string } | undefined;
  if (!r) return null;
  try { return JSON.parse(r.template_json) as CatalogTemplate; } catch { return null; }
}

export function userTemplateExists(db: DB, id: string): boolean {
  return !!db.prepare('SELECT 1 FROM catalog_templates WHERE id = ?').get(id);
}

export function saveUserTemplate(db: DB, t: CatalogTemplate, actor: string): { created: boolean } {
  const now = Date.now();
  const created = !userTemplateExists(db, t.id);
  if (created) {
    db.prepare('INSERT INTO catalog_templates(id, name, kind, category, template_json, created_at, updated_at, created_by) VALUES(?,?,?,?,?,?,?,?)')
      .run(t.id, t.name, t.kind, t.category, JSON.stringify(t), now, now, actor);
  } else {
    db.prepare('UPDATE catalog_templates SET name = ?, kind = ?, category = ?, template_json = ?, updated_at = ? WHERE id = ?')
      .run(t.name, t.kind, t.category, JSON.stringify(t), now, t.id);
  }
  return { created };
}

export function deleteUserTemplate(db: DB, id: string): boolean {
  return db.prepare('DELETE FROM catalog_templates WHERE id = ?').run(id).changes > 0;
}

/** Built-in templates removed from the catalog. They stay in the image, so restoring one is just dropping the row. */
export function listHiddenTemplates(db: DB): string[] {
  return (db.prepare('SELECT template_id FROM catalog_hidden ORDER BY hidden_at DESC').all() as { template_id: string }[]).map(r => r.template_id);
}

export function hideTemplate(db: DB, id: string): boolean {
  if (db.prepare('SELECT 1 FROM catalog_hidden WHERE template_id = ?').get(id)) return false;
  db.prepare('INSERT INTO catalog_hidden(template_id, hidden_at) VALUES(?,?)').run(id, Date.now());
  return true;
}

export function restoreTemplate(db: DB, id: string): boolean {
  return db.prepare('DELETE FROM catalog_hidden WHERE template_id = ?').run(id).changes > 0;
}
