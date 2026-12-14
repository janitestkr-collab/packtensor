from packtensor.sheet import sheet_manifest, nest
from packtensor.verifier import verify


def test_sheet_rotation_and_waste():
    m = sheet_manifest(120,80,[(80,60),(60,80)])
    result = nest(m)
    assert result["waste_mm2"] == 0
    assert verify(m,result["layout"])["utilization"] == 1
    assert all(p["pos"][2] == 0 for p in result["layout"])
