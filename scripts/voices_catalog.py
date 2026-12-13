"""Curated voice catalog for read-to-me.

Single source of truth for the voices offered by the player UI and the
validation performed by the server. Each entry is
(id, name, gender, nationality, lang) where lang is the espeak language
code passed straight through to kokoro.create (no extra g2p packages).

The first twelve entries are the original English-only catalog; their
names, genders, and nationalities are unchanged (a* voices are en-us,
b* voices are en-gb). The remaining entries add the multilingual voices
from the Kokoro v1.0 voices bin.
"""

# (id, name, gender, nationality, lang)
VOICE_CATALOG = [
    # English (US)
    ("af_heart", "Heart", "female", "American", "en-us"),
    ("af_bella", "Bella", "female", "American", "en-us"),
    ("af_nicole", "Nicole", "female", "American", "en-us"),
    ("af_aoede", "Aoede", "female", "American", "en-us"),
    ("af_kore", "Kore", "female", "American", "en-us"),
    ("af_sarah", "Sarah", "female", "American", "en-us"),
    ("am_michael", "Michael", "male", "American", "en-us"),
    ("am_fenrir", "Fenrir", "male", "American", "en-us"),
    ("am_puck", "Puck", "male", "American", "en-us"),
    # English (UK)
    ("bf_emma", "Emma", "female", "British", "en-gb"),
    ("bm_george", "George", "male", "British", "en-gb"),
    ("bm_fable", "Fable", "male", "British", "en-gb"),
    # Spanish
    ("ef_dora", "Dora", "female", "Spanish", "es"),
    ("em_alex", "Alex", "male", "Spanish", "es"),
    # French
    ("ff_siwis", "Siwis", "female", "French", "fr-fr"),
    # Hindi
    ("hf_alpha", "Alpha", "female", "Hindi", "hi"),
    ("hm_omega", "Omega", "male", "Hindi", "hi"),
    # Italian
    ("if_sara", "Sara", "female", "Italian", "it"),
    ("im_nicola", "Nicola", "male", "Italian", "it"),
    # Portuguese
    ("pf_dora", "Dora", "female", "Portuguese", "pt"),
    ("pm_alex", "Alex", "male", "Portuguese", "pt"),
    # Mandarin
    ("zf_xiaoxiao", "Xiaoxiao", "female", "Mandarin", "cmn"),
    ("zf_xiaoni", "Xiaoni", "female", "Mandarin", "cmn"),
    ("zm_yunxi", "Yunxi", "male", "Mandarin", "cmn"),
    ("zm_yunyang", "Yunyang", "male", "Mandarin", "cmn"),
]

# Display languages for the settings picker, in presentation order. Codes
# match the espeak lang values used in the catalog above.
LANGUAGES = [
    ("en-us", "English (US)"),
    ("en-gb", "English (UK)"),
    ("es", "Spanish"),
    ("fr-fr", "French"),
    ("hi", "Hindi"),
    ("it", "Italian"),
    ("pt", "Portuguese"),
    ("cmn", "Mandarin"),
]

VOICE_IDS = tuple(v[0] for v in VOICE_CATALOG)


def voice_lang(voice_id, default="en-us"):
    """Espeak language code for a voice id (default for unknown ids)."""
    for vid, _name, _gender, _nat, lang in VOICE_CATALOG:
        if vid == voice_id:
            return lang
    return default
