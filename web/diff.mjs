export function diffRows(diff) {
  let oldLine, newLine;
  return diff
    .replace(/\n$/, "")
    .split("\n")
    .slice(2)
    .map((text) => {
      const hunk = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)/);
      let number;
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
      } else if (text.startsWith("-")) number = oldLine++;
      else if (text.startsWith("+")) number = newLine++;
      else if (text.startsWith(" ")) {
        oldLine++;
        number = newLine++;
      }
      return { text, number };
    });
}
