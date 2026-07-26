from tagnet.canonicalize import Canonicalizer, normalize_tag, match_key
from tagnet.config import Config


def test_singular_plural_merge_without_embeddings():
    # The exact bug: two notes tagged "poisson distribution" / "poisson
    # distributions" must collapse to one canonical tag (no embeddings needed).
    c = Canonicalizer(Config(), ollama=None)
    a = c.canonical_key("literal", "Poisson Distribution")
    b = c.canonical_key("literal", "poisson distributions")
    assert a == b == "literal:poisson distribution"
    assert c.alias["literal"]["poisson distributions"] == "poisson distribution"


def test_match_key_handles_common_plurals():
    assert match_key("poisson distributions") == "poisson distribution"
    assert match_key("categories") == "category"
    assert match_key("boxes") == "box"
    assert match_key("class") == "class"          # -ss not stripped
    assert match_key("analysis") == "analysi"     # irregular: left roughly alone


def test_normalize_tag():
    assert normalize_tag("  Funeral!! ") == "funeral"
    assert normalize_tag("Problem_Solving") == "problem solving"
    assert normalize_tag("Big-O") == "big-o"
    assert normalize_tag("") == ""


def test_exact_string_fallback_without_ollama():
    # No Ollama client -> exact-string canonicalization only.
    c = Canonicalizer(Config(), ollama=None)
    k1 = c.canonical_key("feeling", "Grief")
    k2 = c.canonical_key("feeling", "grief")     # same after normalize -> merges
    k3 = c.canonical_key("feeling", "mourning")  # distinct -> new canonical
    assert k1 == "feeling:grief"
    assert k2 == "feeling:grief"
    assert k3 == "feeling:mourning"
    assert set(c.canon["feeling"]) == {"grief", "mourning"}


def test_canonicalize_doc_dedupes_max_score():
    c = Canonicalizer(Config(), ollama=None)
    raw = {
        "literal": [{"tag": "Funeral", "score": 0.5}, {"tag": "funeral", "score": 0.9}],
        "abstract": [],
        "feeling": [{"tag": "grief", "score": 0.8}],
    }
    out = c.canonicalize_doc(raw)
    assert out["literal"]["literal:funeral"] == 0.9      # max of 0.5/0.9
    assert out["feeling"]["feeling:grief"] == 0.8


class _StubEmbed:
    """Fake Ollama that returns fixed vectors so we can force a merge."""
    def __init__(self, table):
        self.table = table

    def embed(self, text):
        return self.table.get(text)


def test_embedding_merge_when_above_threshold():
    # dread ~ anxiety (cosine 1.0 here) merges; joy is orthogonal -> new tag.
    table = {"anxiety": [1.0, 0.0], "dread": [1.0, 0.0], "joy": [0.0, 1.0]}
    c = Canonicalizer(Config(default_threshold=0.85), ollama=_StubEmbed(table))
    a = c.canonical_key("feeling", "anxiety")
    d = c.canonical_key("feeling", "dread")     # cosine 1.0 >= 0.85 -> merge
    j = c.canonical_key("feeling", "joy")
    assert a == "feeling:anxiety"
    assert d == "feeling:anxiety"               # merged into anxiety
    assert j == "feeling:joy"
    assert c.alias["feeling"]["dread"] == "anxiety"
