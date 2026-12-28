use mora_audio::phrase_mix::{self, source_time};
use serde_json::Value;

pub fn compile(
    base: &Value,
    recipe: &Value,
    a: &Value,
    b: &Value,
    seconds_a: f64,
    seconds_b: f64,
) -> Result<Value, String> {
    let plan = phrase_mix::compile(base, recipe, a, b)?;
    let number = |key: &str| plan[key].as_f64().unwrap_or_default();
    let time = |key: &str, len: f64| {
        let map: Vec<[f64; 2]> = serde_json::from_value(plan[key].clone()).unwrap_or_default();
        source_time(&map, len)
    };
    if number("aExit") + time("tempoA", number("duration")) > seconds_a + 0.025
        || number("bEntry") + time("tempoB", number("duration") - number("bDelay"))
            > seconds_b + 0.025
    {
        return Err(crate::i18n::tr("Переход выходит за границы аудиозаписи", "Transition exceeds track boundaries").into());
    }
    Ok(plan)
}

#[test]
fn saved_plan_keeps_timing_and_cannot_exceed_decoded_audio() {
    let base = serde_json::json!({"id":"p","tempoB":[[0,1]],"debug":{"processingAllowed":true}});
    let recipe = serde_json::json!({"version":1,"preset":"tail_to_start","timing":{"unit":"seconds","seconds":4},
        "aExit":26,"bEntry":0,"bDelay":0,"handoff":2});
    let plan = compile(&base, &recipe, &Value::Null, &Value::Null, 30., 30.).unwrap();
    assert_eq!(plan["debug"]["phraseMix"]["manual"], true);
    assert_eq!(plan["duration"], 4.);
    assert!(compile(&base, &recipe, &Value::Null, &Value::Null, 29., 30.).is_err());
}
