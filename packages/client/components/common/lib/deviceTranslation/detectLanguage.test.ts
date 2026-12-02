// Specs for the offline language detector. Run with Node's built-in runner:
//   node --conditions=browser --test components/common/lib/deviceTranslation/detectLanguage.test.ts
//
// The detector decides which translation model a message is fed to. A wrong
// confident answer shows the reader garbage; a null answer only hides the
// translation. So the floors below are lopsided on purpose: wrong answers are
// almost forbidden, missing answers are merely limited.
//
// The corpus is everyday chat register: lower case, dropped accents, slang,
// short lines. Sentences in languages we cannot translate are there to prove
// the detector is open-set, including some whose language it has no profile
// for at all ("xx"): those may come back as anything except en/es/pt.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DETECT_MIN_CONFIDENCE,
  DETECT_MIN_LETTERS,
  detectLanguage,
} from "./detectLanguage.ts";

const TARGETS = ["en", "es", "pt"] as const;

/** Of the non-null answers for en/es/pt sentences, at most this share wrong. */
const MAX_TARGET_ERROR = 0.03;
/** en/es/pt sentences of six or more words must get an answer this often. */
const MIN_LONG_ANSWER_RATE = 0.85;
/** Other-language sentences answered en/es/pt, at most this share. */
const MAX_FORCED_RATE = 0.05;

const CORPUS: Record<string, string[]> = {
  en: [
    "hey what are you up to tonight",
    "i think we should leave around six",
    "lol that was so funny",
    "can you send me the link please",
    "i'm not sure if i can make it tomorrow",
    "did you see the game last night",
    "thanks for the help",
    "good morning everyone",
    "where are you guys",
    "i dont know what to do about it anymore",
    "that's what i was thinking too",
    "we need to talk about the server settings",
    "nah im good thanks",
    "who wants to play later",
    "sorry i was away from my keyboard",
    "let me know when you get home",
    "this is the best thing i have ever seen",
    "are you coming to the party on friday",
    "be right back",
    "i just got off work and i am so tired",
    "what time does the stream start",
    "no way that is crazy",
    "my internet keeps dropping out every few minutes",
    "you should try turning it off and on again",
    "happy birthday dude hope you have a great day",
    "does anyone know how to fix this bug",
    "i'll be there in ten minutes",
    "sounds good to me",
    "why is everyone so quiet today",
    "gonna grab some food brb",
    "honestly i have no idea what happened there",
    "she said she would call me back but she never did",
    "can we do this tomorrow instead",
    "the new update broke everything again",
    "i love this song so much",
    "wait what do you mean",
    "they were already gone when we got there",
    "good night see you all tomorrow",
    "it doesn't work on my phone for some reason",
    "how was your weekend",
    "nice one mate",
    "would you rather have pizza or burgers tonight",
    "idk maybe we could just watch a movie",
    "please stop spamming the channel",
    "omg i can't believe he actually did that",
    "anyone up for a quick match",
  ],
  es: [
    "hola como estas",
    "que haces esta noche",
    "no se que hacer con esto la verdad",
    "jajaja eso estuvo muy bueno",
    "me puedes mandar el enlace por favor",
    "creo que deberíamos salir a las seis",
    "buenos días a todos",
    "dónde están ustedes",
    "gracias por la ayuda",
    "ya llegué a casa y estoy muy cansado",
    "eso es lo que yo estaba pensando",
    "tenemos que hablar de la configuración del servidor",
    "no gracias estoy bien",
    "quien quiere jugar más tarde",
    "perdón estaba lejos del teclado",
    "avísame cuando llegues a tu casa",
    "es lo mejor que he visto en mi vida",
    "vas a venir a la fiesta el viernes",
    "ahora vuelvo",
    "acabo de salir del trabajo y tengo mucho sueño",
    "a qué hora empieza el directo",
    "no puede ser que locura",
    "mi internet se cae cada pocos minutos",
    "deberías probar a apagarlo y encenderlo otra vez",
    "feliz cumpleaños tío espero que lo pases genial",
    "alguien sabe cómo arreglar este error",
    "llego en diez minutos",
    "me parece bien",
    "por qué está todo el mundo tan callado hoy",
    "voy a por algo de comer ahora vengo",
    "la verdad no tengo ni idea de lo que pasó",
    "ella dijo que me iba a llamar pero nunca lo hizo",
    "podemos hacerlo mañana mejor",
    "la nueva actualización lo rompió todo otra vez",
    "me encanta esta canción",
    "espera que quieres decir",
    "ellos ya se habían ido cuando llegamos",
    "buenas noches nos vemos mañana",
    "no funciona en mi móvil por alguna razón",
    "qué tal tu fin de semana",
    "muy bien amigo",
    "prefieres pizza o hamburguesas esta noche",
    "no sé quizás podríamos ver una peli",
    "dejen de hacer spam en el canal por favor",
    "wey no manches eso no puede ser",
    "xq no me dijiste nada tb queria ir",
    "alguien para una partida rapida",
    "estoy comiendo con mi familia luego hablamos",
  ],
  pt: [
    "oi tudo bem com você",
    "o que você vai fazer hoje à noite",
    "não sei o que fazer com isso",
    "kkkkk isso foi muito bom",
    "pode me mandar o link por favor",
    "acho que a gente devia sair às seis",
    "bom dia pessoal",
    "onde vocês estão",
    "obrigado pela ajuda",
    "já cheguei em casa e estou muito cansado",
    "era isso que eu estava pensando",
    "precisamos falar sobre as configurações do servidor",
    "não obrigado estou bem",
    "quem quer jogar mais tarde",
    "desculpa eu estava longe do teclado",
    "me avisa quando você chegar em casa",
    "é a melhor coisa que eu já vi na vida",
    "você vai vir na festa na sexta",
    "já volto",
    "acabei de sair do trabalho e tô com muito sono",
    "que horas começa a live",
    "não pode ser que loucura",
    "minha internet cai a cada poucos minutos",
    "você devia tentar desligar e ligar de novo",
    "feliz aniversário mano espero que seu dia seja ótimo",
    "alguém sabe como consertar esse erro",
    "chego em dez minutos",
    "por mim tudo bem",
    "por que todo mundo está tão quieto hoje",
    "vou pegar alguma coisa pra comer já volto",
    "sinceramente não faço ideia do que aconteceu",
    "ela disse que ia me ligar mas nunca ligou",
    "a gente pode fazer isso amanhã",
    "a nova atualização quebrou tudo de novo",
    "eu amo essa música",
    "espera o que você quer dizer",
    "eles já tinham ido embora quando a gente chegou",
    "boa noite até amanhã galera",
    "não funciona no meu celular por algum motivo",
    "como foi seu fim de semana",
    "muito bom cara",
    "você prefere pizza ou hambúrguer hoje",
    "sei lá talvez a gente possa ver um filme",
    "parem de fazer spam no canal por favor",
    "vc viu o jogo ontem nao acreditei",
    "pq vc nao me falou nada tbm queria ir",
    "alguem pra uma partida rapida",
    "estou a jantar com a minha família falamos depois",
    "nao sei se consigo ir amanha",
    "tens de ver isto é mesmo giro",
  ],
  fr: [
    "salut ça va bien et toi",
    "je ne sais pas quoi faire ce soir",
    "tu peux m'envoyer le lien s'il te plaît",
    "on se retrouve à dix-huit heures devant le cinéma",
    "merci beaucoup pour ton aide",
    "c'est vraiment trop drôle mdr",
    "je viens de rentrer du travail et je suis fatigué",
    "est-ce que quelqu'un sait comment réparer ça",
    "bonne nuit tout le monde à demain",
    "pourquoi tu ne m'as rien dit",
  ],
  it: [
    "ciao come stai tutto bene",
    "non so cosa fare stasera",
    "mi puoi mandare il link per favore",
    "ci vediamo alle sei davanti al cinema",
    "grazie mille per l'aiuto",
    "è davvero troppo divertente ahah",
    "sono appena tornato dal lavoro e sono stanco",
    "qualcuno sa come sistemare questo errore",
    "buonanotte a tutti ci sentiamo domani",
    "perché non mi hai detto niente",
  ],
  de: [
    "hallo wie geht es dir heute",
    "ich weiß nicht was ich heute abend machen soll",
    "kannst du mir bitte den link schicken",
    "wir treffen uns um sechs vor dem kino",
    "vielen dank für deine hilfe",
    "das ist wirklich zu lustig",
    "ich bin gerade von der arbeit gekommen und bin müde",
    "weiß jemand wie man diesen fehler behebt",
    "gute nacht zusammen bis morgen",
    "warum hast du mir nichts gesagt",
  ],
  ca: [
    "hola com estàs tot bé",
    "no sé què fer aquesta nit",
    "em pots enviar l'enllaç si us plau",
    "ens veiem a les sis davant del cinema",
    "moltes gràcies per la teva ajuda",
    "això és massa divertit de veritat",
    "acabo d'arribar de la feina i estic molt cansat",
    "algú sap com arreglar aquest error",
    "bona nit a tothom fins demà",
    "per què no m'has dit res",
  ],
  gl: [
    "ola como estás todo ben",
    "non sei que facer esta noite",
    "podes mandarme a ligazón por favor",
    "vémonos ás seis diante do cinema",
    "moitas grazas pola túa axuda",
    "isto é moi divertido de verdade",
    "acabo de chegar do traballo e estou moi canso",
    "alguén sabe como arranxar este erro",
    "boa noite a todos ata mañá",
    "por que non me dixeches nada",
    "hoxe vou xantar coa miña familia",
  ],
  nl: [
    "hoi hoe gaat het met je",
    "ik weet niet wat ik vanavond moet doen",
    "kun je me de link sturen alsjeblieft",
    "we zien elkaar om zes uur voor de bioscoop",
    "heel erg bedankt voor je hulp",
    "dat is echt veel te grappig",
    "ik ben net thuis van mijn werk en ik ben moe",
    "weet iemand hoe je deze fout kunt oplossen",
    "welterusten allemaal tot morgen",
    "waarom heb je me niets verteld",
  ],
  sv: ["jag vet inte vad jag ska göra ikväll", "tack så mycket för hjälpen"],
  da: ["jeg ved ikke hvad jeg skal lave i aften"],
  pl: ["nie wiem co mam dzisiaj robić", "dziękuję bardzo za pomoc"],
  tr: [
    "bu akşam ne yapacağımı bilmiyorum",
    "yardımın için çok teşekkür ederim",
  ],
  ro: ["nu știu ce să fac în seara asta", "mulțumesc mult pentru ajutor"],
  id: [
    "aku tidak tahu harus berbuat apa malam ini",
    "terima kasih banyak atas bantuannya",
  ],
  fi: ["en tiedä mitä tekisin tänä iltana"],
  hu: ["nem tudom mit csináljak ma este"],
  cs: ["nevím co mám dnes večer dělat"],
  // No profile exists for these. Any answer but en/es/pt is acceptable.
  xx: [
    "quid agis hodie amice mi carissime",
    "mi ne scias kion fari ĉi-vespere",
    "ez dakit zer egin gaur gauean",
    "dydw i ddim yn gwybod beth i'w wneud heno",
    "ég veit ekki hvað ég á að gera í kvöld",
    "aš nežinau ką veikti šį vakarą",
    "asdf qwerty zxcvbn hjkl uiop",
  ],
  ru: [
    "привет как дела что делаешь сегодня вечером",
    "я не знаю что с этим делать",
  ],
  uk: ["привіт як справи що робиш сьогодні ввечері"],
  ja: ["今日は何をしていますか", "ありがとうございます"],
  zh: ["你今天晚上想做什么"],
  ko: ["오늘 저녁에 뭐 할 거예요"],
  ar: ["مرحبا كيف حالك اليوم"],
  he: ["שלום מה שלומך היום"],
  el: ["γεια σου τι κάνεις σήμερα"],
  th: ["วันนี้คุณทำอะไรอยู่"],
  hi: ["आज आप क्या कर रहे हैं"],
};

// Short lines on a theme where Portuguese and its neighbours share most of
// their words. Each must come back as its own language or as null.
const NEAR_COGNATES: Record<string, string[]> = {
  pt: [
    "o que eu faço",
    "meu namorado terminou comigo",
    "ele me traiu com a minha amiga",
    "ela não gosta de mim",
    "nossa que ruim",
    "tô sozinha em casa",
    "não acredito nisso",
    "cadê vocês",
    "beijos pra vc",
    "tchau gente",
    "ele mentiu pra mim",
    "esqueci meu celular",
  ],
  es: [
    "mi novia me engañó",
    "mi novia me engaño",
    "mi novio me dejó",
    "me engañó con otro",
    "no lo puedo creer",
    "estoy sola en casa",
    "besos para ti",
  ],
  gl: [
    "a miña moza enganoume",
    "a miña namorada enganoume",
    "o meu namorado deixoume",
    "estou soa na casa",
    "ela non me quere",
    "bicos para ti",
  ],
  it: ["la mia ragazza mi ha tradito", "sono sola a casa", "lei non mi vuole"],
  ca: [
    "la meva xicota m'ha enganyat",
    "la meva parella m'ha traït",
    "no em pots trair així",
    "estic sola a casa",
  ],
  fr: ["ma copine m'a trompé", "je suis seule à la maison", "elle m'aime pas"],
  // Further away, but written with words that also look Portuguese.
  sv: ["dessa e sega", "ta dessa da", "dessa e trasiga"],
  nl: ["ruim die rommel op", "ruim de keuken op"],
};

function assertOwnOrNull(lang: string): void {
  for (const text of NEAR_COGNATES[lang]) {
    const got = detectLanguage(text).lang;
    assert.ok(got === lang || got === null, `${lang}->${got}: ${text}`);
  }
}

const isTarget = (code: string | null): boolean =>
  code !== null && (TARGETS as readonly string[]).includes(code);

const wordCount = (sentence: string): number =>
  sentence.split(/\s+/).filter(Boolean).length;

interface Tally {
  /** expected language -> answer ("null" for none) -> count */
  matrix: Map<string, Map<string, number>>;
  targetAnswered: number;
  targetWrong: number;
  longTotal: number;
  longAnswered: number;
  shortTotal: number;
  shortAnswered: number;
  otherTotal: number;
  otherForced: number;
  wrong: string[];
}

function tally(): Tally {
  const out: Tally = {
    matrix: new Map(),
    targetAnswered: 0,
    targetWrong: 0,
    longTotal: 0,
    longAnswered: 0,
    shortTotal: 0,
    shortAnswered: 0,
    otherTotal: 0,
    otherForced: 0,
    wrong: [],
  };
  for (const [expected, sentences] of Object.entries(CORPUS)) {
    const row = new Map<string, number>();
    out.matrix.set(expected, row);
    for (const sentence of sentences) {
      const { lang } = detectLanguage(sentence);
      const key = lang ?? "null";
      row.set(key, (row.get(key) ?? 0) + 1);
      if (isTarget(expected)) {
        const long = wordCount(sentence) >= 6;
        if (long) out.longTotal++;
        else out.shortTotal++;
        if (lang !== null) {
          out.targetAnswered++;
          if (long) out.longAnswered++;
          else out.shortAnswered++;
          if (lang !== expected) {
            out.targetWrong++;
            out.wrong.push(`${expected}->${lang}: ${sentence}`);
          }
        }
      } else {
        out.otherTotal++;
        if (isTarget(lang)) {
          out.otherForced++;
          out.wrong.push(`${expected}->${lang}: ${sentence}`);
        }
      }
    }
  }
  return out;
}

const RESULT = tally();

test("corpus is large enough to mean something", () => {
  for (const target of TARGETS) {
    assert.ok(CORPUS[target].length >= 40, target);
    const short = CORPUS[target].filter((s) => {
      const words = wordCount(s);
      return words >= 3 && words <= 6;
    });
    assert.ok(short.length >= 10, `${target} short sentences`);
  }
  for (const other of ["fr", "it", "de", "ca", "gl", "nl"]) {
    assert.ok(CORPUS[other].length >= 8, other);
  }
});

test("confusion matrix (expected -> answers)", (t) => {
  for (const [expected, row] of RESULT.matrix) {
    const cells = [...row.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([answer, n]) => `${answer}=${n}`)
      .join(" ");
    t.diagnostic(`${expected.padEnd(3)} ${cells}`);
  }
  t.diagnostic(
    `en/es/pt answered ${RESULT.targetAnswered}, wrong ${RESULT.targetWrong}`,
  );
  t.diagnostic(
    `6+ words answered ${RESULT.longAnswered}/${RESULT.longTotal}, ` +
      `shorter answered ${RESULT.shortAnswered}/${RESULT.shortTotal}`,
  );
  t.diagnostic(
    `other languages forced into en/es/pt ${RESULT.otherForced}/${RESULT.otherTotal}`,
  );
  for (const line of RESULT.wrong) t.diagnostic(`WRONG ${line}`);
  assert.ok(RESULT.matrix.size > 0);
});

test("answers for English, Spanish and Portuguese are almost never wrong", () => {
  assert.ok(RESULT.targetAnswered > 100);
  const rate = RESULT.targetWrong / RESULT.targetAnswered;
  assert.ok(
    rate <= MAX_TARGET_ERROR,
    `${RESULT.targetWrong}/${RESULT.targetAnswered} wrong`,
  );
});

test("sentences of six or more words usually get an answer", () => {
  assert.ok(RESULT.longTotal >= 60);
  const rate = RESULT.longAnswered / RESULT.longTotal;
  assert.ok(
    rate >= MIN_LONG_ANSWER_RATE,
    `${RESULT.longAnswered}/${RESULT.longTotal} answered`,
  );
});

test("other languages are not forced into English, Spanish or Portuguese", () => {
  assert.ok(RESULT.otherTotal >= 60);
  const rate = RESULT.otherForced / RESULT.otherTotal;
  assert.ok(
    rate <= MAX_FORCED_RATE,
    `${RESULT.otherForced}/${RESULT.otherTotal} forced`,
  );
});

test("Spanish and Portuguese are never mistaken for each other", () => {
  assert.equal(RESULT.matrix.get("es")?.get("pt") ?? 0, 0);
  assert.equal(RESULT.matrix.get("pt")?.get("es") ?? 0, 0);

  // Four words, two of them Portuguese only: this once came back null.
  assert.equal(detectLanguage("minha namorada me traiu").lang, "pt");
  assertOwnOrNull("pt");
  assertOwnOrNull("es");
});

test("the open set is real: neighbours mostly come back as themselves", () => {
  // Without their own profiles these would all land on the nearest target.
  for (const lang of ["fr", "it", "de", "ca", "gl", "nl"]) {
    const row = RESULT.matrix.get(lang);
    const right = row?.get(lang) ?? 0;
    assert.ok(
      right * 2 >= CORPUS[lang].length,
      `${lang}: ${right}/${CORPUS[lang].length} identified`,
    );
  }
  // Neighbours of Portuguese, near and far, must not be pulled into it.
  for (const lang of ["gl", "it", "ca", "fr", "sv", "nl"]) {
    assertOwnOrNull(lang);
  }
  assert.equal(detectLanguage("ruim die rommel op").lang, "nl");
});

test("other scripts answer with their own language", () => {
  for (const lang of "ru uk ja zh ko ar he el th hi".split(" ")) {
    assert.ok(CORPUS[lang].length > 0, lang);
    for (const sentence of CORPUS[lang]) {
      assert.equal(detectLanguage(sentence).lang, lang, lang);
    }
  }
  assert.equal(detectLanguage("سلام حال شما چطور است گرم").lang, "fa");
});

test("thresholds are exported and applied", () => {
  assert.equal(typeof DETECT_MIN_CONFIDENCE, "number");
  assert.ok(DETECT_MIN_CONFIDENCE > 0.5 && DETECT_MIN_CONFIDENCE < 1);
  assert.ok(Number.isInteger(DETECT_MIN_LETTERS) && DETECT_MIN_LETTERS >= 4);

  for (const sentences of Object.values(CORPUS)) {
    for (const sentence of sentences) {
      const { lang, confidence } = detectLanguage(sentence);
      assert.ok(confidence >= 0 && confidence <= 1);
      if (lang !== null) assert.ok(confidence >= DETECT_MIN_CONFIDENCE);
      else assert.ok(confidence < DETECT_MIN_CONFIDENCE);
    }
  }
});

test("too little text is null", () => {
  const few = "a".repeat(DETECT_MIN_LETTERS - 1);
  for (const text of ["", "   ", "ok", "lol", "?!?!", "12345 67890", few]) {
    assert.deepEqual(detectLanguage(text), { lang: null, confidence: 0 });
  }
  // Single words and laughter alone are not enough to commit to a model.
  for (const text of ["jajajaja", "hahahaha", "kkkkkkkk", "pizza"]) {
    assert.equal(detectLanguage(text).lang, null);
  }
});

test("markup does not count as text", () => {
  const prose = "acabo de salir del trabajo y tengo mucho sueño";
  const expected = detectLanguage(prose);
  assert.equal(expected.lang, "es");

  const wrapped = [
    `${prose} https://example.com/the/best/thing/you/have/ever/seen`,
    `<@01HZXAMPLE0000000000000000> ${prose} @everyone`,
    `${prose} :thinking_face: :01HZXAMPLE0000000000000000:`,
    `${prose} \`const what = "the thing you would have"\``,
    `${prose}\n\`\`\`js\nif (this) { return that; } // the best of them\n\`\`\``,
    `${prose} ||the butler did it and they all knew||`,
    `${prose} [](https://example.com/what/you/need)`,
    `⟦0⟧ ${prose} ⟦1⟧`,
    `{{0}} ${prose} [[1]] <x2> __MASK_3__ `,
  ];
  for (const text of wrapped) {
    assert.deepEqual(detectLanguage(text), expected);
  }

  // Nothing but markup is nothing.
  const onlyMarkup =
    "https://example.com/this/is/the/way <@01HZXAMPLE0000000000000000> " +
    ":thinking_face: `you would have` ||they were all there||";
  assert.deepEqual(detectLanguage(onlyMarkup), { lang: null, confidence: 0 });
});

test("mixed scripts and junk do not get an answer", () => {
  assert.equal(detectLanguage("привет hello мир world да yes").lang, null);
  assert.equal(detectLanguage("xkcd zzzz qqqq wwww vvvv").lang, null);
  // One familiar word amid text no profile recognises is not an answer.
  assert.equal(detectLanguage("the xqzv bnmk ptrw zzgh").lang, null);
  for (const junk of [undefined, null, 42, {}, []]) {
    assert.deepEqual(detectLanguage(junk as unknown as string), {
      lang: null,
      confidence: 0,
    });
  }
});

test("accents and stretched words are tolerated", () => {
  assert.equal(detectLanguage("NOOOO puede ser, QUÉ LOCURA jajaja").lang, "es");
  assert.equal(detectLanguage("¿a qué hora llegas mañana?").lang, "es");
  assert.equal(detectLanguage("siiiim eu tambem quero muito kkkk").lang, "pt");
});
