// Match the original game markup, not display text with tags stripped.
const whole = body => new RegExp(String.raw`^(?:${body})(?![\s\S])`, "u");
const integer = "(?:0|[1-9][0-9]*)";
const decimal = String.raw`${integer}(?:\.[0-9]+)?`;
const up = amount => String.raw`<@cc\.vup>\+${amount}</>`;
const down = amount => String.raw`<@cc\.vdown>-${amount}</>`;
const keyword = options => String.raw`<@cc\.kw>(?:${options})</>`;
const percent = up(`${decimal}%`);
const capacity = up(integer);
const dream = String.raw`<\$cc\.bd_a1_a2><@cc\.rem>梦境</></>`;
const recovery = up(`(${decimal})`);
const highest = "（同种效果取最高）";

const dormTemplates = [
  ["dorm_group", whole(`进驻宿舍时，该宿舍内所有干员的心情每小时恢复${recovery}${highest}`)],
  ["dorm_single", whole(`进驻宿舍时，使该宿舍内除自身以外心情未满的某个干员每小时恢复${recovery}${highest}`)],
  ["dorm_self", whole(`进驻宿舍时，自身心情每小时恢复${recovery}`)],
];

// Consumption deltas use vdown/+ for a penalty and vup/- for a reduction.
const consume = String.raw`心情每小时消耗(?:<@cc\.vdown>\+(${decimal})|<@cc\.vup>(-${decimal}))</>`;
const selfConsumeTemplates = [
  ["power", whole(`进驻发电站时，${consume}`)],
  ["office", whole(`进驻人力办公室时，人脉资源的联络速度${percent}，${consume}`)],
  ["manufacturing", whole(`进驻制造站时，(?:生产力${percent}|仓库容量上限${capacity}|` +
    `生产力${down(`${decimal}%`)}，仓库容量上限${capacity}|` +
    `生产力${percent}，仓库容量上限${down(integer)})，${consume}`)],
  ["trading", whole(`进驻贸易站时，(?:订单获取效率${percent}|订单上限${capacity})，${consume}`)],
];

const job = keyword("先锋|近卫|重装|狙击|术师|医疗|辅助|特种");
const recipe = keyword("作战记录|贵金属|源石");
const workshopRecipe = `(?:${keyword("精英材料|基建材料|技巧概要|芯片|任意类材料")}|` +
  `${keyword("手性屈光体")}或${keyword("重相位对映体")})`;

// Closed list of effects on production/training metrics. No arbitrary terms,
// game variables, or trailing clauses may be consumed by these patterns.
const neutralTemplates = [
  whole(`进驻制造站时，(?:${recipe}类配方的)?生产力${percent}`),
  whole(`进驻贸易站时，(?:订单获取效率${percent}(?:，且订单上限${capacity})?|订单上限${capacity})`),
  whole(`进驻贸易站时，订单获取效率${percent}，同时每有1层${dream}，则订单获取效率额外${percent}`),
  whole(`进驻发电站时，无人机充能速度${percent}`),
  whole(`进驻人力办公室时，人脉资源的联络速度${percent}`),
  whole(String.raw`进驻会客室时，线索搜集速度提升<@cc\.vup>${decimal}%</>`),
  whole("进驻会客室时，更容易获得线索板上尚未拥有的线索"),
  whole(`进驻回收站时，材料转化效率${percent}`),
  whole(`进驻训练室协助位时，(?:${job})?干员的专精技能训练速度${percent}`),
  whole(String.raw`进驻加工站加工${workshopRecipe}时，副产品的产出概率提升<@cc\.vup>${decimal}%</>`),
];

function fitsRuntime(value) {
  // Match the manifest's finite-number check and reject nonzero values that underflow to zero.
  const number = Number(value);
  return Number.isFinite(number) && (number !== 0 || !/[1-9]/u.test(value));
}

export function compileMoodEffect(skill) {
  const descriptionRich = skill?.descriptionRich;
  if (typeof descriptionRich !== "string") return null;
  for (const [kind, template] of dormTemplates) {
    const match = template.exec(descriptionRich);
    if (match) {
      const value = match[1];
      return fitsRuntime(value) ? {kind, value} : null;
    }
  }
  for (const [facility, template] of selfConsumeTemplates) {
    const match = template.exec(descriptionRich);
    if (match) {
      const value = match[1] ?? match[2];
      return fitsRuntime(value) ? {kind: "self_consume", value, facility} : null;
    }
  }
  return neutralTemplates.some(template => template.test(descriptionRich)) ? {kind: "neutral", value: "0"} : null;
}
