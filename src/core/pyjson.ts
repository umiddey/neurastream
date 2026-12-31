/** Test for a non-null, non-array object. Args: candidate value. Returns: object type guard. */
export function isObj(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Preserve object identity. Args: candidate value. Returns: the object or null. */
export function asObj(v: unknown): Record<string, unknown> | null {
	return isObj(v) ? v : null;
}

export class PyFloat {
	constructor(public value: number) {}
}

/** Python's ensure_ascii form. Whole-string calls: a string grown letter by letter keeps a node per letter. */
function pyString(s: string): string {
	return JSON.stringify(s).replace(/[\x7f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function pyNumber(n: number, asFloat: boolean): string {
	if (!Number.isFinite(n)) return "NaN";
	if (Object.is(n, -0)) return asFloat ? "-0.0" : "0";
	if (Number.isInteger(n) && Math.abs(n) < 1e15) return asFloat ? `${n}.0` : String(n);
	let s = JSON.stringify(n);
	s = s.replace(/e([+-]?)(\d+)$/, (_m, sign: string, d: string) => {
		const sg = sign === "-" ? "-" : "+";
		return `e${sg}${d.padStart(2, "0")}`;
	});
	if (asFloat && !s.includes(".") && !s.includes("e")) s += ".0";
	return s;
}

export function pyDumps(v: unknown): string {
	if (v === null || v === undefined) return "null";
	if (typeof v === "boolean") return v ? "true" : "false";
	if (typeof v === "number") return pyNumber(v, false);
	if (v instanceof PyFloat) return pyNumber(v.value, true);
	if (typeof v === "string") return pyString(v);
	if (Array.isArray(v)) return `[${v.map(pyDumps).join(", ")}]`;
	if (typeof v === "object") {
		const parts = Object.keys(v as object).map(k => `${pyString(k)}: ${pyDumps((v as Record<string, unknown>)[k])}`);
		return `{${parts.join(", ")}}`;
	}
	return "null";
}

/** Exact code-unit prefix of pyDumps, without visiting discarded values or retaining their storage. */
export function pyDumpsPrefix(value: unknown, limit: number): string {
	let out = "";
	function append(text: string): void {
		out += text.length <= limit - out.length ? text : text.slice(0, limit - out.length);
	}
	function string(text: string): void {
		// Escaping never shortens, so the letters past the room left cannot reach the output.
		append(pyString(text.length < limit ? text : text.slice(0, limit)));
	}
	function visit(v: unknown): void {
		if (out.length >= limit) return;
		if (v === null || v === undefined) append("null");
		else if (typeof v === "boolean") append(v ? "true" : "false");
		else if (typeof v === "number") append(pyNumber(v, false));
		else if (v instanceof PyFloat) append(pyNumber(v.value, true));
		else if (typeof v === "string") string(v);
		else if (Array.isArray(v)) {
			append("[");
			for (let i = 0; i < v.length && out.length < limit; i++) {
				if (i) append(", ");
				if (out.length < limit && i in v) visit(v[i]);
			}
			append("]");
		} else if (typeof v === "object") {
			append("{");
			let first = true;
			for (const key in v) {
				if (out.length >= limit) break;
				if (!Object.hasOwn(v, key)) continue;
				if (!first) append(", ");
				first = false;
				if (out.length >= limit) break;
				string(key);
				append(": ");
				if (out.length < limit) visit((v as Record<string, unknown>)[key]);
			}
			append("}");
		} else append("null");
	}
	visit(value);
	// All Python JSON output is ASCII. Copy only this bounded result, never a slice of a full dump.
	return Buffer.from(out, "ascii").toString("ascii");
}

/** Python dict repr for a string->int map (agent-ledger provider counts). */
export function pyDictInt(obj: Record<string, number>): string {
	const parts = Object.entries(obj).map(([k, n]) => `'${k}': ${n}`);
	return `{${parts.join(", ")}}`;
}
