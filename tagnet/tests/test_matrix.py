import math

import numpy as np

from tagnet.matrix import CorrelationModel


def test_ppmi_hand_computed_two_tags():
    m = CorrelationModel(dim=4)
    a = m.ensure_tag("literal:a")
    b = m.ensure_tag("literal:b")
    m.add_document([(a, 1.0), (b, 1.0)])       # single co-occurrence, weight 1
    p = m.ppmi_matrix()
    # M=[[0,1],[1,0]], total=2, row=[1,1] -> ratio=2 -> PMI=ln2, PPMI=ln2
    assert p.shape == (2, 2)
    assert p[0][0] == 0.0 and p[1][1] == 0.0
    assert math.isclose(p[0][1], math.log(2.0), rel_tol=1e-12)
    assert math.isclose(p[0][1], p[1][0], rel_tol=1e-12)   # symmetric


def test_ppmi_clips_negative_to_zero():
    # Two tags that co-occur less than chance still clip to 0 (never negative).
    m = CorrelationModel(dim=4)
    for k in ["literal:a", "literal:b", "literal:c"]:
        m.ensure_tag(k)
    # a-b strong, a-c weak, b-c strong -> some PMI values go negative pre-clip
    m.add_document([(0, 1.0), (1, 1.0)])
    m.add_document([(1, 1.0), (2, 1.0)])
    m.add_document([(0, 0.1), (2, 0.1)])
    p = m.ppmi_matrix()
    assert (p >= 0).all()


def test_embeddings_zero_padded_when_vocab_below_dim():
    m = CorrelationModel(dim=8)
    m.ensure_tag("literal:a"); m.ensure_tag("literal:b")
    m.add_document([(0, 1.0), (1, 1.0)])
    m.refit()
    assert m.embeddings.shape == (2, 8)          # width stable at dim
    # trailing columns beyond rank are zero
    assert np.allclose(m.embeddings[:, 2:], 0.0)


def test_foldin_points_toward_its_cluster():
    # Build two tight clusters, refit, then add a new tag that co-occurs only
    # with cluster-1 tags. Its fold-in vector must align with cluster 1.
    m = CorrelationModel(dim=16)
    c1 = [m.ensure_tag(f"literal:c1_{i}") for i in range(4)]
    c2 = [m.ensure_tag(f"literal:c2_{i}") for i in range(4)]
    for _ in range(3):
        m.add_document([(i, 1.0) for i in c1])
        m.add_document([(i, 1.0) for i in c2])
    m.refit()
    centroid1 = m.embeddings[c1].mean(axis=0)
    centroid2 = m.embeddings[c2].mean(axis=0)

    newt = m.ensure_tag("literal:newcomer")
    m.add_document([(newt, 1.0)] + [(i, 1.0) for i in c1])
    m.refresh_foldins()
    fold = m.embedding(newt)

    def cos(a, b):
        na, nb = np.linalg.norm(a), np.linalg.norm(b)
        return float(np.dot(a, b) / (na * nb)) if na and nb else 0.0

    assert cos(fold, centroid1) > cos(fold, centroid2)


def test_correlate_ranks_cluster_neighbours_first():
    m = CorrelationModel(dim=16)
    c1 = [m.ensure_tag(f"literal:x{i}") for i in range(4)]
    c2 = [m.ensure_tag(f"literal:y{i}") for i in range(4)]
    for _ in range(3):
        m.add_document([(i, 1.0) for i in c1])
        m.add_document([(i, 1.0) for i in c2])
    m.refit()
    top = [k for k, _ in m.correlate(c1[0], k=3)]
    assert all(key.startswith("literal:x") for key in top)
