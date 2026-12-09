# Decisions

## 2026-05-11

เลือกใช้:
- Obsidian
- markdown memory
- OpenClaw

เหตุผล:
- local first
- cost ต่ำ
- ง่ายต่อ agent

## 2026-12-10 — Chat evidence: candidate extraction

เลือก:
- `scripts/extract_candidates.js` รัน rule bundle แบบ deterministic → candidate file + run manifest
- `source_ref` ใน candidate = `src_` + hash ของ path `.txt` (ไม่เผยชื่อไฟล์แชท)
- `candidate_id` ไม่รวม `run_id` → review เดิมใช้ต่อได้ถ้า evidence ไม่เปลี่ยน
- ignore `knowledge/datasets/drafts/` ใน Git เพราะมีข้อความแชท (de-identified แล้ว) และ captures

เหตุผล:
- ทำขั้น "extracted candidate" ใน Milestone 1 ให้ครบ ก่อนทำขั้น review
- ไม่ใช้ LLM/network → ผลซ้ำได้ ตรวจได้