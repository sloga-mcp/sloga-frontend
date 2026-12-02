// Offline source-language detection for short chat messages.
//
// The answer picks which translation model a message is fed to, so a wrong
// confident answer shows the reader garbage while a null answer only means "no
// translation offered". Everything here is tuned towards null when unsure.
//
// The candidate set is deliberately much wider than the languages we can
// translate: a French or Galician message has to lose to its own profile, not
// be squeezed into the nearest supported one. Removing candidates makes the
// detector MORE confident and less correct.
//
// Never log or throw the text handled here.
import { CYRILLIC_TRIGRAMS, LATIN_TRIGRAMS } from "./vendor/detect/trigrams.ts";

/** Answers below this are reported as null. */
export const DETECT_MIN_CONFIDENCE = 0.8;

/** Text with fewer letters than this (after stripping markup) is null. */
export const DETECT_MIN_LETTERS = 6;

/** Rank offset that flattens the head of a trigram profile. */
const RANK_OFFSET = 8;
/** Trigrams overlap each other, so each one is worth a fraction of a word. */
const TRIGRAM_WEIGHT = 0.3;
/** Evidence, in nats, for a token found in a language's word list. */
const WORD_WEIGHT = 2;
/** Evidence against a language for a letter its alphabet does not have. */
const FOREIGN_LETTER_PENALTY = 3;
const FOREIGN_LETTER_CAP = 3;
/** Evidence for laughter spelled the way one language spells it. */
const LAUGHTER_WEIGHT = 2;
/** Evidence for inverted punctuation. */
const INVERTED_MARK_WEIGHT = 2.5;
/**
 * Share of the text's trigrams the winning profile must recognise before its
 * win counts in full. Text in a language outside the candidate set still has
 * a "best" candidate; this is what keeps that from becoming an answer.
 */
const MIN_TRIGRAM_SUPPORT = 0.45;
/** A script must own this share of the letters to be judged at all. */
const MIN_SCRIPT_SHARE = 0.6;

interface LanguageSpec {
  /** ISO 639-1 code returned to callers. */
  code: string;
  /** Key into the vendored trigram table. */
  profile: string;
  /** Non-ASCII letters the language writes with; null skips the check. */
  letters: string | null;
  /** High-frequency function words and chat forms, space separated. */
  words: string;
}

// Word lists hold the unaccented spelling next to the accented one wherever
// people drop accents in chat. A word shared by several languages belongs in
// every one of their lists: leaving it out of one hands the others a margin
// they have not earned.
const LATIN_LANGUAGES: readonly LanguageSpec[] = [
  {
    code: "en",
    profile: "eng",
    letters: "",
    words: `the be to of and a in that have i it for not on with he as you do
      at this but his by from they we say her she or an will my one all would
      there their what so up out if about who get which go me when make can
      like time no just him know take people into year your good some could
      them see other than then now look only come its over think also back
      after use two how our work first well way even new want because any
      these give day most us is are was were been am im dont don t s ll re ve
      m d didn doesn isn wasn won cant gonna wanna gotta yeah yep nah omg idk
      btw thx thanks please hey hi hello sorry really very much too here where
      why got did does had has should let need still going being more tonight
      today tomorrow yesterday something anything nothing someone anyone
      everyone never always maybe sure right okay guys great night morning
      again off those ever said already away keeps every need needs made told
      tell went gone came saw seen find found gave took put keep help show
      hear heard play playing believe happen happened write lose lost wait
      send stay buy watch watching stop remember love home house school friend
      friends man kid kids mom dad brother sister week month long last next
      few many own same different early late while though through during
      before under since until without around down little big small old bad
      best better worse pretty kinda thing things stuff lot lots feel looks
      looking doing done trying tried check call called talk talking ask asked
      mean means wrong true hard easy fun cool nice bro dude mate wow yes nope
      finished forgot forget whose outside inside turn left`,
  },
  {
    code: "es",
    profile: "spa",
    letters: "áéíóúüñ",
    words: `de la que el en y a los se del las un por con no una su para es al
      lo como más mas pero sus le ya o fue este ha sí si porque esta son entre
      está cuando muy sin sobre ser tiene también tambien me hasta hay donde
      dónde han quien quién están estan estado desde todo nos todos uno les ni
      contra otros ese eso había ante ellos e esto mí mi antes algunos qué
      unos yo otro otras otra él tanto esa estos mucho nada muchos cual sea
      poco ella estar haber estas estaba estamos algunas algo nosotros mis tú
      tu te ti tus ellas os estoy estás eres soy somos tengo tienes tenemos
      quiero quieres puedo puedes puede voy vas va vamos van hacer hago haces
      hace hola gracias bueno buena buenos buenas días dias noches tardes bien
      mal aquí aqui ahí ahora hoy mañana ayer luego entonces pues vale claro
      vez nunca siempre casa cosa cosas día dia año años tiempo verdad favor
      cómo cuándo usted ustedes hecho dijo dice creo sé ver vi gusta q xq tb
      tmb wey güey tío tio amigo amiga mucha muchas ningún alguien nadie
      todavía todavia aún aun tal igual mejor peor era eran fui sido hemos he
      has noche alguna alguno quizás quizas iba dejen quería queria tenía
      tenia podía sabía dije dijiste tener quiere queremos quieren pueden
      podemos saber sabes sabe sabemos decir digo dices dar doy fueron viene
      vienen vengo veo ves vemos salir salgo sale llegar llego llega llegas
      pasar pasa pasó hablar hablo habla hablamos mirar mira oye dime dame
      necesito necesitas necesita comer jugar juego trabajo trabajar escuela
      clase amigos gente mundo vida nuevo nueva viejo grande pequeño menos
      después despues mientras aunque además ademas tampoco hombre mujer chico
      chica niño niña madre padre hermano hermana semana mes lunes martes
      miércoles jueves viernes sábado domingo último última primero primera
      cada mismo misma solo bastante demasiado casi cerca lejos dentro fuera
      pronto tarde temprano nuestro nuestra cuánto cuanto seguro acabo acabas
      acaba fuerte manda llama llamar toca gustan parece queda quedar podría
      debería deberías haciendo estaban estabas tuve tuvo hizo hice puse vino
      dio vimos estuvo fuimos hora horas da das dan`,
  },
  {
    code: "pt",
    profile: "por",
    letters: "áàâãçéêíóôõúü",
    words: `de a o que e do da em um para é com não nao uma os no se na por
      mais as dos como mas foi ao ele das tem à seu sua ou ser quando muito há
      nos já ja está esta eu também tambem só so pelo pela até ate isso ela
      entre era depois sem mesmo aos ter seus quem nas me esse eles estão
      estao você voce tinha foram essa num nem suas meu às minha têm numa
      pelos elas havia seja qual será nós tenho lhe deles essas esses pelas
      este dele tu te vocês voces lhes meus minhas teu tua teus tuas nosso
      nossa dela estes estas aquele aquela isto aquilo estou estamos estava
      sou somos são sao fui temos tive teve vou vai vamos vão vao fazer faço
      faz fez quero quer queria posso pode podem olá ola oi obrigado obrigada
      bom boa bons boas dia noite tarde bem mal aqui aí lá agora hoje amanhã
      amanha ontem então entao pois claro vez nunca sempre casa coisa coisas
      ano anos tempo verdade favor onde porque acho sei ver vi gosto vc vcs tb
      tbm pq pra pro tá ta tô to né ne blz mano cara galera gente obg mt mto
      hj muita muitas muitos nenhum alguém alguem ninguém ainda tal igual
      melhor pior eram sido tudo todo todos toda todas nada algo outro outra
      outros outras uns umas dá dar deu dizer disse diz ia tens novo talvez
      queremos querem podemos saber sabe sabemos digo vem vêm venho vejo vê
      vemos sair saio sai chegar chego chega passar passa passou falar falo
      fala falamos olhar olha preciso precisa precisamos comer jogar jogo
      trabalho trabalhar escola aula amigos mundo vida nova velho grande
      pequeno pouco menos enquanto embora além homem mulher menino menina mãe
      pai irmão irmã semana mês segunda terça quarta quinta sexta sábado
      domingo último última primeiro primeira cada mesma sozinho bastante
      demais quase perto longe dentro fora logo cedo quanto certeza seguro
      acabei acabou acaba forte manda liga ligar parece fica ficar fico ficou
      poderia deveria devia fazendo estavam tava fiz veio fomos esteve gostei
      gosta gostam atrás hora horas ir mim ruim namorado namorada namorados
      namoradas namorar namoro trair traiu traindo traição traicao sozinha
      nenhuma disso nisso nessa nesse pessoal beijo beijos bjs tchau vlw
      cadê`,
  },
  {
    code: "fr",
    profile: "fra",
    letters: "àâæçéèêëîïôœùûüÿ",
    words: `de la le et les des en un une du que est pour qui dans a à par
      plus pas au sur ne se ce il sont ou avec son elle ils nous vous je tu on
      mais comme tout y aux été être fait cette ces ses leur leurs mon ma mes
      ton ta tes notre votre nos vos c j l d n s t m qu ai as avons avez ont
      suis es sommes êtes etes était etait avait vais vas va allons allez vont
      fais faire dit dire peux peut veux veut sais sait bien très tres aussi
      oui non si quoi quand où comment pourquoi parce car donc alors ici là
      maintenant aujourd hui demain hier jamais toujours rien quelque chose
      quelqu personne bonjour bonsoir salut merci beaucoup plaît plait svp stp
      désolé desole ça ca cela moi toi lui eux elles même meme encore déjà
      deja trop peu chez sans sous entre après apres avant jour nuit soir
      matin maison temps an ans vrai mdr ptdr ouais nan bon bonne mieux te me
      monde avoir veulent pouvons savoir savons dis venir viens vient vois
      voit sortir sors arriver arrive passer passe parler parle regarder
      regarde besoin manger jouer jeu travail travailler école ecole amis gens
      vie nouveau nouvelle vieux grand petit moins pendant homme femme garçon
      fille enfant mère père frère soeur sœur semaine mois lundi mardi
      mercredi jeudi vendredi samedi dimanche dernier dernière premier
      première chaque seul assez presque près loin dehors bientôt tard tôt
      combien sûr fini fort appelle appeler semble reste pourrais devrais
      étais avais fois heure heures oublié mangé`,
  },
  {
    code: "it",
    profile: "ita",
    letters: "àèéìíîòóùú",
    words: `di e il la che è per un una in non a del della dei delle le i lo
      gli da con si su sono come ma più piu al alla anche o ha ho hai abbiamo
      avete hanno io tu lui lei noi voi loro mi ti ci vi mio mia miei tuo tua
      suo sua nostro vostro questo questa questi queste quello quella quelli
      cosa cose chi dove quando perché perche quanto se no sì sei siamo siete
      era erano stato stata essere avere fare faccio fai fa facciamo fanno
      fatto vado vai va andiamo vanno andare posso puoi può puo possiamo
      voglio vuoi vuole so sai sa dire dico dice detto vedere vedo bene male
      molto molta molti tanto tutto tutti tutta tutte niente nulla qualcosa
      qualcuno nessuno mai sempre ora adesso oggi domani ieri qui qua lì là
      ciao grazie prego buongiorno buonasera buonanotte scusa scusi favore
      piacere allora quindi però pero poi già gia ancora troppo poco meglio
      peggio casa giorno notte sera tempo anno anni vero l d c dell nell all
      sull dall nel nella nei sul sulla dal dalla ed ne cui tra fra senza dopo
      prima ahah boh dai me te vogliono possono sapere sappiamo vengo viene
      vedi vede vediamo uscire esco arrivare arrivo arriva passare passa
      parlare parlo parla parliamo guardare guarda bisogno mangiare giocare
      gioco lavoro lavorare scuola amici gente mondo vita nuovo nuova vecchio
      grande piccolo meno mentre uomo donna ragazzo ragazza bambino madre
      padre fratello sorella settimana mese lunedì martedì mercoledì giovedì
      venerdì sabato domenica ultimo ultima primo ogni stesso stessa solo
      abbastanza quasi vicino lontano dentro fuori presto tardi sicuro finito
      forte chiama chiamare sembra resta potrei dovrei facendo stavo stava
      avevo aveva volta nuovo ore`,
  },
  {
    code: "de",
    profile: "deu",
    letters: "äöüß",
    words: `der die und in den von zu das mit sich des auf für fur ist im dem
      nicht ein eine als auch es an werden aus er hat dass sie nach wird bei
      einer um am sind noch wie einem über uber einen so zum war haben nur
      oder aber vor zur bis mehr durch man sein wurde sei ich du wir ihr mich
      mir dich dir uns euch mein meine dein deine kein keine bin bist seid
      habe hast habt hatte kann kannst können konnen will willst wollen muss
      musst müssen mussen soll weiß weiss was wer wo wann warum wenn weil ob
      dann denn doch ja nein nichts etwas jemand niemand immer nie jetzt heute
      morgen gestern hier da dort gut schlecht sehr viel viele wenig alle
      alles hallo danke bitte tschüss guten gute tag abend nacht schon mal
      wieder ganz genau vielleicht natürlich gern gerne machen mache macht
      gehen gehe geht kommen komme kommt sagen sagt sehen haus zeit jahr jahre
      uhr diese dieser dieses diesen`,
  },
  {
    code: "ca",
    profile: "cat",
    letters: "àçèéíïòóúü",
    words: `de la que el i a en un per amb no una és es els les del al com més
      mes però pero se si ho ha hi són son o ja aquest aquesta això aixo molt
      molta molts moltes jo tu ell ella nosaltres vosaltres ells elles meu
      meva teu teva seu seva nostre vostre què qui quan on perquè perque també
      tambe sense fins des entre sobre tot tots tota totes tothom res cap algú
      ningú mai sempre ara avui demà dema ahir aquí aqui allà bé be malament
      bon bona bons bones dia nit tarda hola gràcies gracies adéu adeu sisplau
      plau estic estàs està estem esteu estan sóc soc ets som sou tinc tens té
      tenim teniu tenen vull vols vol volem puc pots pot podem vaig vas va
      anem aneu van fer faig fas fa fem feu fan era eren ser estat tenir poder
      voler anar dir diu dic veure veig casa cosa coses any anys temps veritat
      favor crec sé saps sap l d m s t n li ens us em et dels als pel pels uns
      unes doncs clar potser encara millor pitjor gaire massa força mica
      volen poden saber sabem venir vinc ve veus veu veiem sortir surto
      arribar arribo arriba passar passa parlar parlo parla parlem mirar mira
      necessito necessita menjar jugar joc feina treball treballar escola
      classe amics gent món vida nou nova vell gran petit poc menys després
      mentre home dona noi noia nen nena mare pare germà germana setmana
      dilluns dimarts dimecres dijous divendres dissabte diumenge últim última
      primer primera cada mateix mateixa sol bastant gairebé prop lluny dins
      fora aviat tard quant segur acabo acaba fort truca trucar sembla queda
      quedar podria hauria fent estava estaven vam hora hores altra vegada he
      has hem heu han trair`,
  },
  {
    code: "gl",
    profile: "glg",
    letters: "áéíóúüñï",
    words: `de a o que e do da en un para é con non unha os no se na por máis
      mais as dos como pero foi ao el das ten á seu súa sua ou ser cando moi
      hai nos xa está esta eu tamén tamen só so polo pola ata iso ela entre
      era despois sen mesmo aos ter seus quen nas me ese eles están estan
      vostede tiña foron esa nun nin súas meu miña teñen nunha polos elas
      había sexa cal será nós teño lle deles ti te vós vos lles meus miñas teu
      túa teus túas noso nosa este estes estas aquel aquela isto aquilo estou
      estamos estaba son somos fun temos vou vai imos van facer fago fai fixo
      quero quere quería podo pode poden podes ola grazas bo boa bos boas día
      dia noite tarde ben mal aquí aqui aí alí agora hoxe mañá onte entón pois
      claro vez nunca sempre casa cousa cousas ano anos tempo verdade favor
      onde porque creo sei ver vin moita moitas moitos ningún alguén ninguén
      aínda ainda tal igual mellor peor eran sido todo todos toda todas nada
      algo outro outra outros outras uns unhas dá dar deu dicir dixo di coa
      ás queremos queren podemos saber sabe sabemos digo vén veñen veño vexo
      ve vemos saír saio sae chegar chego chega pasar pasa pasou falar falo
      fala falamos ollar olla preciso precisa comer xogar xogo traballo
      traballar escola clase amigos xente mundo vida novo nova vello grande
      pequeno pouco menos mentres ademais home muller neno nena nai pai irmán
      irmá semana mes luns martes mércores xoves venres sábado domingo último
      última primeiro primeira cada mesma bastante demasiado case preto lonxe
      dentro fóra logo cedo canto seguro acabo acaba forte manda chama chamar
      parece queda quedar podería debería facendo estaban tiven fixen veu
      fomos estivo gusta gustan hora horas ir coma namorado namorada
      namorados namoradas namorar namoro`,
  },
  {
    code: "nl",
    profile: "nld",
    letters: "éëïóöüèá",
    words: `de van het een en in is dat op te zijn voor met die niet aan er om
      ook als dan maar bij of uit nog naar door ze zich over heeft hij wordt
      tot je mij me u ons onze jullie wij we ik jij zij hem haar hun mijn jouw
      geen ben bent was waren heb hebt hebben had kan kunt kun kunnen wil wilt
      willen moet moeten zal zullen weet wat wie waar wanneer waarom hoe omdat
      want dus toch ja nee niets iets iemand niemand altijd nooit nu vandaag
      morgen gisteren hier daar goed slecht heel veel weinig alle alles hallo
      hoi dank bedankt alsjeblieft doei dag avond nacht al weer misschien
      natuurlijk graag maken maak maakt gaan ga gaat komen kom komt zeggen
      zegt zien huis tijd jaar uur deze dit worden werd meer wel echt even
      gewoon lekker leuk mooi net erg ruim`,
  },
  {
    code: "ro",
    profile: "ron",
    letters: "ăâîșțşţ",
    words: `și si nu este e sunt un o de la în in cu pe ce că ca să sa mai dar
      eu tu el ea noi voi ei mă ma te se ne vă va am ai are avem au fost fi
      fac face pot poate vreau vrei știu stiu bine foarte mult aici acum azi
      mâine ieri da salut bună buna mulțumesc multumesc pentru din care cum
      unde când cand cine tot nimic ceva asta acest această lui a`,
  },
  {
    code: "pl",
    profile: "pol",
    letters: "ąćęłńóśźż",
    words: `i w nie na to że ze się sie z do jest co jak a ale o ja ty on ona
      my wy oni mnie mi ci go jej nas was ich mam masz ma mamy mają jestem
      jesteś są był była było być mogę może chcę wiem bardzo dobrze tak tu
      tutaj teraz dzisiaj dziś jutro wczoraj cześć dziękuję dzięki proszę dla
      od po za przez czy gdzie kiedy kto już tylko też wszystko nic coś ten ta
      tego`,
  },
  {
    code: "tr",
    profile: "tur",
    letters: "çğıöşüâî",
    words: `bir ve bu da de ne için icin çok cok ben sen o biz siz onlar mi mı
      mu mü var yok değil degil ama ile gibi daha en her şey sey ya evet hayır
      hayir tamam merhaba selam teşekkürler lütfen nasıl nasil neden nerede
      kim şimdi simdi bugün bugun yarın yarin dün iyi kötü güzel bana sana
      beni seni benim senin olarak kadar sonra önce ki`,
  },
  {
    code: "sv",
    profile: "swe",
    letters: "åäöé",
    words: `och i att det som en på är av för med till den har de inte om ett
      han men var jag sig från vi så kan man när hon nu ska du mig dig min din
      vad hur varför vem här där bara också mycket bra tack hej ja nej idag
      imorgon igår eller vill vet gör göra kommer blir alla allt något ingen`,
  },
  {
    code: "da",
    profile: "dan",
    letters: "æøåé",
    words: `og i at det som en på er af for med til den har de ikke om et han
      men var jeg sig fra vi så kan man når hun nu skal du mig dig min din
      hvad hvordan hvorfor hvem her der bare også meget godt tak hej ja nej
      idag imorgen igår eller vil ved gør gøre kommer bliver alle alt noget
      ingen`,
  },
  {
    code: "nb",
    profile: "nob",
    letters: "æøåéóòô",
    words: `og i at det som en på er av for med til den har de ikke om et han
      men var jeg seg fra vi så kan man når hun nå skal du meg deg min din hva
      hvordan hvorfor hvem her der bare også mye bra takk hei ja nei idag
      imorgen igår eller vil vet gjør gjøre kommer blir alle alt noe ingen`,
  },
  {
    code: "fi",
    profile: "fin",
    letters: "äöå",
    words: `ja on ei se että etta en ole olen olet oli minä mina sinä sina hän
      me te he mitä mita miksi missä missa kuka kun jos mutta tai niin myös
      myos vain nyt tänään tanaan huomenna eilen hyvä hyva hyvin paljon kiitos
      hei moi joo kyllä kylla tämä tama tuo ne ovat voi voin haluan tiedä
      tieda kanssa kuin mikä mika`,
  },
  {
    code: "id",
    profile: "ind",
    letters: "",
    words: `yang dan di ke dari ini itu untuk dengan tidak nggak gak ga aku
      saya kamu dia kita kami mereka ada akan sudah udah belum bisa mau juga
      atau tapi karena apa siapa kapan dimana bagaimana kenapa sekarang hari
      besok kemarin baik bagus banyak terima kasih halo ya iya lagi saja aja
      sama pada jadi kalau harus sangat`,
  },
  {
    code: "cs",
    profile: "ces",
    letters: "áčďéěíňóřšťúůýž",
    words: `a i v na se je to že ze s z do co jak ale o já ja ty on ona my vy
      oni mě me mi ti ho jí nás vás mám máš má máme mají jsem jsi jsou byl
      byla bylo být můžu může chci vím moc dobře dobre ano ne tady teď ted
      dnes zítra včera ahoj děkuji dekuji díky diky prosím prosim pro od po za
      kde kdy kdo už uz jen taky všechno nic něco ten ta`,
  },
  {
    code: "hu",
    profile: "hun",
    letters: "áéíóöőúüű",
    words: `a az és es nem hogy is egy van volt meg de én en te ő mi ti ők ok
      ez azt ezt mit miért miert hol ki mikor hogyan vagy csak már mar még
      most ma holnap tegnap jó jo nagyon sok igen szia helló köszönöm koszonom
      kérem kerem vagyok vagyunk tudom akarok lesz kell lehet mint ha el fel
      be ide itt ott`,
  },
  {
    code: "vi",
    profile: "vie",
    letters: null,
    words: `và là có co không khong của cua tôi toi bạn ban anh em chị nó
      chúng ta này đó đây gì gi ai khi nào sao đâu rất nhiều cũng nhưng hoặc
      vì nếu thì mà đã đang sẽ được cho với trong ngoài một hai cảm ơn xin
      chào vâng dạ rồi nhé nha ơi`,
  },
  {
    code: "tl",
    profile: "tgl",
    letters: "ñ",
    words: `ang ng sa na at ay mga ako ikaw ka siya kami tayo kayo sila ko mo
      niya namin natin ninyo nila ito iyan iyon dito diyan doon hindi oo wala
      may mayroon kung pero dahil para kasi lang din rin naman pa po ba ano
      sino kailan saan bakit paano ngayon bukas kahapon salamat kumusta mabuti
      maganda`,
  },
  {
    code: "hr",
    profile: "hrv",
    letters: "čćđšž",
    words: `i u je da se na ne to s za o a ali što sto kako ja ti on ona mi vi
      oni me te ga nas vas ih sam si smo ste su bio bila bilo biti mogu može
      moze hoću hocu znam jako dobro tu ovdje sada danas sutra jučer jucer bok
      hvala molim od po gdje kada tko već vec samo također sve ništa nista
      nešto nesto taj ta`,
  },
  {
    code: "sw",
    profile: "swh",
    letters: "",
    words: `na ya wa kwa ni la za katika kuwa hii hiyo huyo yake wake mimi
      wewe yeye sisi nyinyi wao si sio ndiyo hapana nini nani lini wapi vipi
      sasa leo kesho jana nzuri sana asante habari jambo karibu tafadhali
      lakini au kama pia tu bado kila kitu mtu watu`,
  },
];

const CYRILLIC_LANGUAGES: readonly LanguageSpec[] = [
  {
    code: "ru",
    profile: "rus",
    letters: "абвгдежзийклмнопрстуфхцчшщъыьэюяё",
    words: `и в не на что я это как он она мы вы они но да нет так уже только
      еще ещё мне тебе меня тебя с по за из у к от для или если когда где кто
      почему привет спасибо пожалуйста сегодня завтра вчера хорошо очень был
      была было быть есть`,
  },
  {
    code: "uk",
    profile: "ukr",
    letters: "абвгґдеєжзиіїйклмнопрстуфхцчшщьюя",
    words: `і й в у не на що я це як він вона ми ви вони але так ні вже тільки
      ще мені тобі мене тебе з по за із до від для або якщо коли де хто чому
      привіт дякую будь ласка сьогодні завтра вчора добре дуже був була було
      бути є та`,
  },
  {
    code: "bg",
    profile: "bul",
    letters: "абвгдежзийклмнопрстуфхцчшщъьюя",
    words: `и в не на че аз това как той тя ние вие те но да така вече само
      още ми ти ме с по за от до при или ако когато къде кой защо здравей
      благодаря моля днес утре вчера добре много беше бях съм си е сме са се`,
  },
  {
    code: "be",
    profile: "bel",
    letters: "абвгдеёжзійклмнопрстуўфхцчшыьэюя",
    words: `і ў в не на што я гэта як ён яна мы вы яны але так ужо толькі яшчэ
      мне табе мяне цябе з па за ад да для або калі дзе хто чаму прывітанне
      дзякуй ласка сёння заўтра ўчора добра вельмі быў была было быць ёсць`,
  },
  {
    code: "sr",
    profile: "srp",
    letters: "абвгдђежзијклљмнњопрстћуфхцчџш",
    words: `и у је да се на не то с за о а али што како ја ти он она ми ви они
      ме те га нас вас их сам си смо сте су био била било бити могу може хоћу
      знам јако добро ту овде сада данас сутра јуче здраво хвала молим од по
      где када ко већ само такође све ништа нешто`,
  },
];

interface Profile {
  code: string;
  ranks: Map<string, number>;
  size: number;
  letters: Set<string> | null;
  words: Set<string>;
}

function buildProfiles(
  specs: readonly LanguageSpec[],
  table: Readonly<Record<string, string>>,
): Profile[] {
  return specs.map((spec) => {
    const trigrams = (table[spec.profile] ?? "").split("|");
    const ranks = new Map<string, number>();
    trigrams.forEach((trigram, rank) => ranks.set(trigram, rank));
    return {
      code: spec.code,
      ranks,
      size: trigrams.length,
      letters: spec.letters === null ? null : new Set(spec.letters),
      words: new Set(spec.words.split(/\s+/).filter(Boolean)),
    };
  });
}

let latinProfiles: Profile[] | undefined;
let cyrillicProfiles: Profile[] | undefined;

// Built on first use: the worker may never be asked to detect anything.
function profilesFor(script: "latin" | "cyrillic"): Profile[] {
  if (script === "latin") {
    latinProfiles ??= buildProfiles(LATIN_LANGUAGES, LATIN_TRIGRAMS);
    return latinProfiles;
  }
  cyrillicProfiles ??= buildProfiles(CYRILLIC_LANGUAGES, CYRILLIC_TRIGRAMS);
  return cyrillicProfiles;
}

/**
 * Removes everything that is not prose: it either carries no language (links,
 * ids, placeholders) or carries the wrong one (code, English emoji names).
 */
function stripMarkup(text: string): string {
  return (
    text
      .normalize("NFC")
      // Fenced then inline code.
      .replace(/```[\s\S]*?(?:```|$)/g, " ")
      .replace(/`[^`\n]*`/g, " ")
      // Spoilers are never translated, so they must not steer detection.
      .replace(/\|\|[\s\S]*?\|\|/g, " ")
      // Markdown link targets, then bare links and e-mail addresses.
      .replace(/\]\([^)\s]*\)/g, "] ")
      .replace(/\b(?:https?:\/\/|www\.)\S+/gi, " ")
      .replace(/\S+@\S+\.\S+/g, " ")
      // Mentions, channel and role references.
      .replace(/<[@#%][^>\s]*>/g, " ")
      .replace(/@[\p{L}\p{N}_]+/gu, " ")
      // Emoji shortcodes and custom emoji ids.
      .replace(/:[A-Za-z0-9_+-]+:/g, " ")
      // Placeholders left by masking. Their exact shape belongs to the
      // masking module, so this takes every bracketed token form, private
      // use characters, and any token carrying a digit or an underscore.
      .replace(/[⟦⦃【｛][^\s]*?[⟧⦄】｝]/g, " ")
      .replace(/\{\{[^{}]*\}\}/g, " ")
      .replace(/\[\[[^[\]]*\]\]/g, " ")
      .replace(/<[^<>\s]{1,40}>/g, " ")
      .replace(/[-]/g, " ")
      .replace(/\S*[\p{N}_]\S*/gu, " ")
      .toLowerCase()
  );
}

type Script =
  | "latin"
  | "cyrillic"
  | "greek"
  | "arabic"
  | "hebrew"
  | "hangul"
  | "kana"
  | "han"
  | "thai"
  | "devanagari";

const SCRIPTS: ReadonlyArray<[Script, RegExp]> = [
  ["latin", /\p{Script=Latin}/u],
  ["cyrillic", /\p{Script=Cyrillic}/u],
  ["greek", /\p{Script=Greek}/u],
  ["arabic", /\p{Script=Arabic}/u],
  ["hebrew", /\p{Script=Hebrew}/u],
  ["hangul", /\p{Script=Hangul}/u],
  ["kana", /[\p{Script=Hiragana}\p{Script=Katakana}]/u],
  ["han", /\p{Script=Han}/u],
  ["thai", /\p{Script=Thai}/u],
  ["devanagari", /\p{Script=Devanagari}/u],
];

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

/**
 * Counts letters per script. Only letters are counted (not the combining
 * marks some scripts carry), so the counts never exceed the letter total.
 */
function countScripts(letters: readonly string[]): Map<Script, number> {
  const counts = new Map<Script, number>();
  for (const letter of letters) {
    for (const [script, pattern] of SCRIPTS) {
      if (!pattern.test(letter)) continue;
      counts.set(script, (counts.get(script) ?? 0) + 1);
      break;
    }
  }
  return counts;
}

const LAUGHTER_ES = /^(?:ja|je|ji){2,}j?$/;
const LAUGHTER_PT = /^(?:k{3,}|(?:rs){2,}|(?:ks){2,})$/;
const LAUGHTER_ANY =
  /^(?:(?:a?ha){2,}h?|(?:he){2,}h?|(?:hi){2,}|lo+l|lmf?ao+)$/;

interface Ranked {
  code: string | null;
  /** Probability of the winner among the candidates, damped by support. */
  confidence: number;
}

/** Scores one script's candidates against the tokens written in it. */
function rank(
  tokens: readonly string[],
  profiles: readonly Profile[],
  invertedMarks: number,
): Ranked {
  const prose: string[] = [];
  let laughsEs = 0;
  let laughsPt = 0;
  for (const token of tokens) {
    if (LAUGHTER_ES.test(token)) laughsEs++;
    else if (LAUGHTER_PT.test(token)) laughsPt++;
    else if (!LAUGHTER_ANY.test(token)) {
      // "siiii" and "nooo" are the plain word, stretched.
      prose.push(token.replace(/(\p{L})\1{2,}/gu, "$1"));
    }
  }

  const joined = ` ${prose.join(" ")} `;
  const trigrams: string[] = [];
  for (let i = 0; i + 3 <= joined.length; i++) {
    trigrams.push(joined.slice(i, i + 3));
  }

  let best = -1;
  let bestScore = -Infinity;
  let bestSupport = 0;
  const scores: number[] = [];

  profiles.forEach((profile, index) => {
    let score = 0;
    let recognised = 0;
    for (const trigram of trigrams) {
      const position = profile.ranks.get(trigram);
      if (position === undefined) continue;
      recognised++;
      score +=
        TRIGRAM_WEIGHT *
        Math.log((profile.size + RANK_OFFSET) / (position + RANK_OFFSET));
    }

    let known = 0;
    for (const token of prose) {
      if (profile.words.has(token)) known++;
    }
    score += WORD_WEIGHT * known;

    if (profile.letters) {
      let foreign = 0;
      for (const char of joined) {
        if (char > "\u007f" && !profile.letters.has(char)) foreign++;
      }
      score -= FOREIGN_LETTER_PENALTY * Math.min(foreign, FOREIGN_LETTER_CAP);
    }

    if (profile.code === "es") {
      score += LAUGHTER_WEIGHT * Math.min(laughsEs, 2);
      score += INVERTED_MARK_WEIGHT * Math.min(invertedMarks, 2);
    }
    if (profile.code === "pt") score += LAUGHTER_WEIGHT * Math.min(laughsPt, 2);

    scores.push(score);
    if (score > bestScore) {
      best = index;
      bestScore = score;
      // A word-list hit vouches for the whole token.
      const vouched =
        trigrams.length === 0
          ? 0
          : Math.max(
              recognised / trigrams.length,
              prose.length === 0 ? 0 : known / prose.length,
            );
      bestSupport = vouched;
    }
  });

  if (best < 0 || !Number.isFinite(bestScore)) {
    return { code: null, confidence: 0 };
  }

  let total = 0;
  for (const score of scores) total += Math.exp(score - bestScore);
  const posterior = 1 / total;
  const support = Math.min(1, bestSupport / MIN_TRIGRAM_SUPPORT);
  return { code: profiles[best].code, confidence: posterior * support };
}

function tokensOf(text: string, letter: RegExp): string[] {
  return text.split(/[^\p{L}]+/u).filter((token) => {
    if (!token) return false;
    for (const char of token) {
      if (!letter.test(char)) return false;
    }
    return true;
  });
}

const PERSIAN_LETTERS = /[پچژگ]/;
const URDU_LETTERS = /[ٹڈڑےںھ]/;

/**
 * Guesses the language a message is written in.
 *
 * Returns an ISO 639-1 code, or null when the text is too short, mixes
 * scripts, or does not clearly beat the runner-up. `confidence` is 0..1.
 */
export function detectLanguage(text: string): {
  lang: string | null;
  confidence: number;
} {
  if (typeof text !== "string") return { lang: null, confidence: 0 };

  const stripped = stripMarkup(text);
  const letterList = stripped.match(/\p{L}/gu) ?? [];
  const letters = letterList.length;
  if (letters < DETECT_MIN_LETTERS) return { lang: null, confidence: 0 };

  const counts = countScripts(letterList);
  const of = (script: Script): number => counts.get(script) ?? 0;

  // Japanese mixes kana with Han, so the two are weighed as one script.
  const cjk = of("kana") + of("han");
  let top: Script = "latin";
  let topCount = -1;
  for (const [script] of SCRIPTS) {
    const size = script === "kana" || script === "han" ? cjk : of(script);
    if (size > topCount) {
      top = script;
      topCount = size;
    }
  }
  const share = topCount / letters;
  if (share < MIN_SCRIPT_SHARE) return { lang: null, confidence: share };

  let lang: string | null;
  let confidence: number;
  if (top === "latin" || top === "cyrillic") {
    const letter =
      top === "latin" ? /\p{Script=Latin}/u : /\p{Script=Cyrillic}/u;
    const ranked = rank(
      tokensOf(stripped, letter),
      profilesFor(top),
      top === "latin" ? count(stripped, /[¿¡]/g) : 0,
    );
    lang = ranked.code;
    confidence = ranked.confidence * share;
  } else {
    confidence = share;
    if (top === "kana" || top === "han") {
      lang = of("kana") / cjk > 0.1 ? "ja" : "zh";
    } else if (top === "arabic") {
      lang = URDU_LETTERS.test(stripped)
        ? "ur"
        : PERSIAN_LETTERS.test(stripped)
          ? "fa"
          : "ar";
    } else {
      lang = {
        greek: "el",
        hebrew: "he",
        hangul: "ko",
        thai: "th",
        devanagari: "hi",
      }[top];
    }
  }

  if (lang === null || confidence < DETECT_MIN_CONFIDENCE) {
    return { lang: null, confidence };
  }
  return { lang, confidence };
}
