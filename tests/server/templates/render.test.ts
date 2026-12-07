import { describe, expect, it } from 'vitest';
import { renderTemplate, type Sender } from '../../../src/server/templates/render.js';
import type { Lead } from '../../../src/server/jira/leads.js';

const sender: Sender = { name: 'Mario Rossi', company: 'Acme', signature: 'Mario\nAcme' };
const lead = (over: Partial<Lead> = {}): Lead => ({
  issueKey: 'LO-1', spaceKey: 'LO', email: 'a@b.it', status: 'da contattare', threadIds: [], ...over,
});
const tpl = (subject: string, body: string) => ({ subject, body });

describe('renderTemplate', () => {
  it('substitutes all placeholders', () => {
    const r = renderTemplate(
      tpl('Ciao {nome}', '{nome} {cognome} di {azienda}, {mittente}\n{firma}'),
      lead({ firstName: 'Anna', lastName: 'Verdi', company: 'Beta' }),
      sender,
    );
    expect(r).toEqual({ subject: 'Ciao Anna', text: 'Anna Verdi di Beta, Mario Rossi\nMario\nAcme' });
  });

  it('uses the fallback when the value is missing or blank', () => {
    const r = renderTemplate(tpl('s', '{nome|Buongiorno}, x'), lead({ firstName: '   ' }), sender);
    expect(r).toEqual({ subject: 's', text: 'Buongiorno, x' });
  });

  it('errors when a value is missing and there is no fallback', () => {
    expect(renderTemplate(tpl('s', 'Da {azienda}'), lead(), sender)).toEqual({ error: 'missing-field', field: 'azienda' });
    expect(renderTemplate(tpl('s', 'Da {azienda|}'), lead(), sender)).toEqual({ error: 'missing-field', field: 'azienda' });
  });

  it('checks the subject too', () => {
    expect(renderTemplate(tpl('Ciao {nome}', 'x'), lead(), sender)).toEqual({ error: 'missing-field', field: 'nome' });
  });

  it('rejects unknown placeholders', () => {
    expect(renderTemplate(tpl('s', 'Ciao {foo}'), lead(), sender)).toEqual({ error: 'unknown-placeholder', field: 'foo' });
  });

  it('treats an injected "{x}" as literal text but still flags it', () => {
    const r = renderTemplate(tpl('s', 'Ciao {nome}'), lead({ firstName: '{x}' }), sender);
    expect(r).toEqual({ error: 'residual-brace' });
  });

  it('does not re-parse substituted values', () => {
    const r = renderTemplate(tpl('s', '{nome} {cognome}'), lead({ firstName: '{cognome', lastName: 'Verdi}' }), sender);
    expect(r).toEqual({ error: 'residual-brace' });
  });

  it('flags stray braces in the template', () => {
    expect(renderTemplate(tpl('s', 'ciao {'), lead(), sender)).toEqual({ error: 'residual-brace' });
    expect(renderTemplate(tpl('s', 'ciao }'), lead(), sender)).toEqual({ error: 'residual-brace' });
  });
});
