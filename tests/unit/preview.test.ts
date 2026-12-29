import { describe, it, expect } from 'vitest';
import { extractPreview } from '../../src/ui/preview';

describe('extractPreview', () => {
  it('strips LF frontmatter and a leading heading', () => {
    expect(extractPreview('---\ntags: [secret]\n---\n\n# Title\nVisible body.')).toBe('Visible body.');
  });

  it('strips frontmatter written with Windows line endings', () => {
    expect(extractPreview('---\r\ntags: [secret]\r\n---\r\n\r\nVisible body after frontmatter.'))
      .toBe('Visible body after frontmatter.');
  });

  it('strips a leading heading written with Windows line endings', () => {
    expect(extractPreview('---\r\ntags: [secret]\r\n---\r\n\r\n# Title\r\nVisible body.')).toBe(
      'Visible body.',
    );
    expect(extractPreview('# Title\r\n')).toBe('');
    expect(extractPreview('Visible body.\r\nSecond line.')).toBe('Visible body. Second line.');
  });

  it('leaves a body that merely contains a rule', () => {
    expect(extractPreview('Intro\n---\nmore')).toBe('Intro --- more');
  });

  it('keeps a leading horizontal rule that is not frontmatter', () => {
    expect(extractPreview('---\nA paragraph after a horizontal rule.')).toBe(
      '--- A paragraph after a horizontal rule.',
    );
  });

  it('strips empty frontmatter before the body', () => {
    expect(extractPreview('---\n---\nbody')).toBe('body');
  });

  it('strips empty frontmatter written with Windows line endings', () => {
    expect(extractPreview('---\r\n---\r\nbody')).toBe('body');
  });

  it('keeps the text between empty frontmatter and a later horizontal rule', () => {
    expect(extractPreview('---\n---\nfirst part\n\n---\nsecond part')).toBe('first part --- second part');
    expect(extractPreview('---\r\n---\r\nfirst part\r\n\r\n---\r\nsecond part')).toBe('first part --- second part');
  });

  it('strips empty frontmatter with no body', () => {
    expect(extractPreview('---\n---')).toBe('');
  });

  it('cuts at a word boundary and marks the cut', () => {
    const preview = extractPreview('container '.repeat(40));
    expect(preview).toBe(`${'container '.repeat(14).trim()}…`);
    expect(extractPreview(`${'x'.repeat(139)} next`)).toBe(`${'x'.repeat(139)}…`);
    expect(extractPreview(`${'x'.repeat(140)} next`)).toBe(`${'x'.repeat(140)}…`);
  });

  it('shows text that fits without an ellipsis', () => {
    expect(extractPreview('x'.repeat(140))).toBe('x'.repeat(140));
  });

  it('cuts text without spaces at 140 characters and keeps emoji whole', () => {
    expect(extractPreview('x'.repeat(300))).toBe(`${'x'.repeat(140)}…`);
    expect(extractPreview('会'.repeat(300))).toBe(`${'会'.repeat(140)}…`);
    expect(extractPreview(`x${'😀'.repeat(200)}`)).toBe(`x${'😀'.repeat(69)}…`);
  });
});
