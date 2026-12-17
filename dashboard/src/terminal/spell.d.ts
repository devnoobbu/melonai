declare module 'nspell' {
  const nspell: (aff: string, dic: string) => { correct(w: string): boolean; suggest(w: string): string[]; add(w: string): unknown };
  export default nspell;
}
declare module '*/dictionary-en/index.aff?raw' { const s: string; export default s; }
declare module '*/dictionary-en/index.dic?raw' { const s: string; export default s; }
