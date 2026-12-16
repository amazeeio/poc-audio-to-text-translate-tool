// POSIX single-quote a value so a copied curl command can't break out of the argument.
export const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
