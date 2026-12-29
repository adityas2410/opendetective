"""Resolve turn-local graph navigation against the cited rows and pages, without a model call."""

import re
from collections import defaultdict

MARKER = re.compile(r"\[\[([Gg]\d{1,8})\|([^\[\]|\r\n]+)(?:\|([^\[\]\r\n]*))?\]\]")


def supports(target, citation):
    # The entire cited excerpt must belong to this target. A range spanning
    # several transactions cannot identify one of them by overlap alone.
    return any(s["id"] == citation["id"] and s["start"] <= citation["start"]
               and citation["end"] <= s["end"] for s in target["support"])


def bind_links(text, available, checked, audit):
    """Only navigate to retrieved items. Never create edges from prose."""
    used = {}
    uncertain = set()
    labels = defaultdict(list)
    for ref, target in available.items():
        labels[target["kind"], target["label"].casefold()].append(ref)

    def link(ref, phrase):
        item = available[ref]
        used[ref] = {k: v for k, v in item.items() if k != "support"}
        return f"[{phrase}](#{ref})"

    def reject(ref, reason):
        audit.append({"ref": ref, "reason": reason})

    def paragraph(block):
        def replace(match):
            ref, phrase = match[1].upper(), match[2].strip()
            evidence = (match[3] or "").strip().upper()
            if not re.fullmatch(r"E[1-9][0-9]{0,3}", evidence) or int(evidence[1:]) > len(checked):
                reject(ref, "invalid-evidence-ref" if evidence else "missing-evidence-ref")
                return phrase
            source = checked[int(evidence[1:]) - 1]
            audit.append({"ref": ref, "evidence": evidence, "id": source["id"],
                          "start": source["start"], "end": source["end"]})
            # The normal citation renderer turns the validated E handle into a
            # location button, including when graph navigation is withheld.
            citation = f" [[{evidence}]]"
            result = resolve(match, ref, phrase, source)
            return result + citation

        def resolve(match, ref, phrase, source):
            item = available.get(ref)
            if not item:
                reject(ref, "unknown-reference")
                return phrase
            relation = item["kind"] == "relationship"
            if not relation and item["label"].casefold() != phrase.casefold():
                reject(ref, "label-mismatch")
                return phrase
            candidates = labels[item["kind"], item["label"].casefold()]
            choices = [r for r in candidates if supports(available[r], source)]
            if not relation and len(candidates) > 1:
                uncertain.add(item["label"])
            if len(choices) != 1:
                reject(ref, "ambiguous-support" if choices else "missing-support")
                return phrase
            chosen = choices[0]
            if relation:
                edge = available[chosen]
                if (edge["source"], edge["target"]) != (item["source"], item["target"]):
                    reject(ref, "different-endpoints")
                    return phrase
                if edge.get("from") and edge.get("to"):
                    # Reject an explicit reversal even if the row and the verb look plausible.
                    left = MARKER.sub(lambda m: m[2], block[:match.start()]).casefold().strip()
                    right = MARKER.sub(lambda m: m[2], block[match.end():]).casefold().strip()
                    if (edge["from"] != edge["to"] and left.endswith(edge["to"].casefold())
                            and right.startswith(edge["from"].casefold())):
                        reject(ref, "reversed-direction")
                        return phrase
                if phrase.casefold() != edge["label"].casefold():
                    if not edge.get("from") or not edge.get("to"):
                        reject(ref, "unknown-direction")
                        return phrase
                    audit.append({"ref": ref, "reason": "linked-paraphrase", "replacement": chosen})
                    return phrase + " " + link(chosen, edge_label(edge))
            if chosen != ref:
                audit.append({"ref": ref, "reason": "different-evidence", "replacement": chosen})
            return link(chosen, phrase)

        return MARKER.sub(replace, block)

    body = "\n\n".join(paragraph(p) for p in text.split("\n\n"))
    if uncertain and not re.search(r"\b(?:unresolved|namesakes|matching name alone|separate graph entries)\b", body, re.I):
        names = ", ".join(sorted(uncertain))
        body += ("\n\n**Identity check.** The graph has separate entries for " + names +
                 ". A shared name alone does not establish that the records refer to the same entity.")
    audit.append({"linked": list(used), "unused": [r for r in available if r not in used]})
    return body, used


def edge_label(edge):
    return " → ".join((edge["from"], edge["label"], edge["to"])).replace("[", "(").replace("]", ")")
