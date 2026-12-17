// Results are stored as 'Not Run' (run stopped / never produced a result) and shown as 'Not Run Yet' for cases
// never run. Both are shown as 'Not Executed', the term the test report uses. Only the label changes, not the stored value.
export const NOT_EXECUTED = 'Not Executed';
export const statusLabel = (s: string) => (s === 'Not Run' || s === 'Not Run Yet' ? NOT_EXECUTED : s);
