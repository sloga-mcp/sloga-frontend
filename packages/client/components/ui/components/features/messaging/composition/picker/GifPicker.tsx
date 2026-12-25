import {
  Match,
  Show,
  Suspense,
  Switch,
  createContext,
  createMemo,
  createSignal,
  useContext,
} from "solid-js";

import { Trans } from "@lingui-solid/solid/macro";
import { VirtualContainer } from "@minht11/solid-virtual-container";
import { useQuery } from "@tanstack/solid-query";
import { styled } from "styled-system/jsx";

import { useClient } from "@revolt/client";
import { isGuestUser } from "@revolt/client/guestPolicy";
import env from "@revolt/common/lib/env";
import {
  CircularProgress,
  TextField,
  typography,
} from "@revolt/ui/components/design";

import { CompositionMediaPickerContext } from "./CompositionMediaPicker";

type GifCategory = { title: string; image: string };

type GifResult = {
  url: string;
  media_formats: Record<"webm" | "tinywebm", { url: string }>;
};

const FilterContext = createContext<(value: string) => void>();

/**
 * Preview media goes through our own media proxy. The provider's hosts are
 * not in the app's content policy (media and images load from our origin
 * only), so a direct URL is refused and the pane stays blank; the proxy also
 * keeps the viewer's address away from the provider. The URL sent to chat is
 * left as it is.
 */
function useMediaProxy() {
  const client = useClient();
  return (url: string | undefined) =>
    url ? (client()?.proxyFile(url) ?? url) : "";
}

export function GifPicker() {
  const client = useClient();
  const { screenKeyboard } = useContext(CompositionMediaPickerContext);
  const [filter, setFilter] = createSignal("");

  const fliterLowercase = () => filter().toLowerCase();

  // A guest gets no GIF requests. Every request in this file is made by
  // Categories or GifSearch, so for a guest neither is mounted and the pane
  // stays empty. The composer already hides the GIF button for a guest.
  const guest = () => isGuestUser(client()?.user);

  return (
    <Stack>
      <TextField
        autoFocus={!screenKeyboard}
        variant="filled"
        placeholder="Search for GIFs..."
        value={filter()}
        onMouseDown={(e) => {
          // Blocks focusing by hand too, which a phone relies on
          if (!screenKeyboard) e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
        }}
        onChange={(e) => setFilter(e.currentTarget.value)}
      />
      <Show when={!guest()}>
        <Suspense fallback={<CircularProgress />}>
          <Switch
            fallback={
              <FilterContext.Provider value={setFilter}>
                <Categories />
              </FilterContext.Provider>
            }
          >
            <Match when={fliterLowercase()}>
              <GifSearch query={fliterLowercase()} />
            </Match>
          </Switch>
        </Suspense>
      </Show>
      <Attribution>Powered by GIPHY</Attribution>
    </Stack>
  );
}

const Attribution = styled("div", {
  base: {
    ...typography.raw({ class: "label", size: "small" }),

    display: "flex",
    justifyContent: "end",
    flexShrink: 0,
    padding: "var(--gap-sm) var(--gap-md)",

    fontWeight: 600,
    letterSpacing: "0.5px",
    color: "var(--md-sys-color-outline)",
    userSelect: "none",
  },
});

const Stack = styled("div", {
  base: {
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
  },
});

type CategoryItem =
  | {
      /**
       * Category entry
       */
      t: 0;
      category: GifCategory;
    }
  | {
      /**
       * Trending entry
       */
      t: 1;
      gif: GifResult | null;
    };

function Categories() {
  let targetElement!: HTMLDivElement;

  const client = useClient();

  const trendingCategories = useQuery<GifCategory[]>(() => ({
    queryKey: ["trendingGifCategories"],
    queryFn: () => {
      const [authHeader, authHeaderValue] = client()!.authenticationHeader;

      return fetch(`${env.DEFAULT_GIFBOX_URL}/categories?locale=en_US`, {
        headers: {
          [authHeader]: authHeaderValue,
        },
      }).then((r) => r.json());
    },
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  }));

  const trendingGif = useQuery<GifResult | null>(() => ({
    queryKey: ["trendingGif1"],
    queryFn: () => {
      const [authHeader, authHeaderValue] = client()!.authenticationHeader;

      return fetch(`${env.DEFAULT_GIFBOX_URL}/trending?locale=en_US&limit=1`, {
        headers: {
          [authHeader]: authHeaderValue,
        },
      })
        .then((r) => r.json())
        .then((resp) => resp.results[0]);
    },
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
    initialData: null,
  }));

  const items = createMemo(() => {
    return [
      {
        t: 1,
        gif: trendingGif.data,
      },
      ...(trendingCategories.data?.map((category) => ({ t: 0, category })) ??
        []),
    ] as CategoryItem[];
  });

  return (
    <div ref={targetElement} use:invisibleScrollable>
      <VirtualContainer
        items={items()}
        scrollTarget={targetElement}
        itemSize={{ height: 120, width: 200 }}
        crossAxisCount={(measurements) =>
          Math.floor(measurements.container.cross / measurements.itemSize.cross)
        }
      >
        {CategoryItem}
      </VirtualContainer>
    </div>
  );
}

const CategoryItem = (props: {
  style: unknown;
  tabIndex: number;
  item: CategoryItem;
}) => {
  const setFilter = useContext(FilterContext);
  const proxied = useMediaProxy();

  return (
    <Category
      style={{
        ...(props.style as object),
        "background-image": `linear-gradient(to right, #0006, #0006), url("${proxied(props.item.t === 0 ? props.item.category.image : props.item.gif?.url)}")`,
      }}
      tabIndex={props.tabIndex}
      role="listitem"
      onClick={() =>
        setFilter!(props.item.t === 0 ? props.item.category.title : "trending")
      }
      onMouseDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }}
    >
      <Switch fallback={<Trans>Trending GIFs</Trans>}>
        <Match when={props.item.t === 0}>
          {(props.item as CategoryItem & { t: 0 }).category.title}
        </Match>
      </Switch>
    </Category>
  );
};

const Category = styled("div", {
  base: {
    ...typography.raw({ class: "title", size: "small" }),

    width: "200px",
    height: "120px",
    backgroundSize: "cover",
    backgroundPosition: "center",

    color: "white",
    display: "flex",
    padding: "var(--gap-md)",

    alignItems: "end",
    justifyContent: "end",

    cursor: "pointer",
  },
});

function GifSearch(props: { query: string }) {
  let targetElement!: HTMLDivElement;

  const client = useClient();

  const search = useQuery<GifResult[]>(() => ({
    queryKey: ["gifs", props.query],
    queryFn: () => {
      const [authHeader, authHeaderValue] = client()!.authenticationHeader;

      return fetch(
        `${env.DEFAULT_GIFBOX_URL}/` +
          (props.query === "trending"
            ? `trending?locale=en_US`
            : `search?locale=en_US&query=${encodeURIComponent(props.query)}`),
        {
          headers: {
            [authHeader]: authHeaderValue,
          },
        },
      )
        .then((r) => r.json())
        .then((resp) => resp.results);
    },
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  }));

  return (
    <div ref={targetElement} use:invisibleScrollable>
      <VirtualContainer
        items={search.data as never /* resource */}
        scrollTarget={targetElement}
        itemSize={{ height: 120, width: 200 }}
        crossAxisCount={(measurements) =>
          Math.floor(measurements.container.cross / measurements.itemSize.cross)
        }
      >
        {GifItem}
      </VirtualContainer>
    </div>
  );
}

const GifItem = (props: {
  style: unknown;
  tabIndex: number;
  item: GifResult;
}) => {
  const { onMessage } = useContext(CompositionMediaPickerContext);
  const proxied = useMediaProxy();

  return (
    <Gif
      playsinline
      loop
      autoplay
      muted
      preload="auto"
      role="listitem"
      style={props.style as string}
      tabIndex={props.tabIndex}
      src={proxied(props.item.media_formats.tinywebm.url)}
      onClick={() => onMessage(props.item.url)}
    />
  );
};

const Gif = styled("video", {
  base: {
    width: "200px",
    height: "120px",
    cursor: "pointer",
    objectFit: "cover",
  },
});
