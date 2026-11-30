interface PeerEndpoint {
  id: string;
  address: string;
}

interface PeerAddressExchange<T> extends PeerEndpoint {
  discover: () => Iterable<PeerEndpoint>;
  isCurrent: () => boolean;
  send: (address: string) => Promise<T>;
  replayable: boolean;
}

/** A discovered endpoint is only a hint. The sender must still pin the known identity. */
export async function exchangePeerAtKnownAddress<T>({
  id,
  address,
  discover,
  isCurrent,
  send,
  replayable,
}: PeerAddressExchange<T>): Promise<{ response: T; address: string }> {
  function requireCurrent() {
    if (!isCurrent()) throw new Error("REMOTE_DISCONNECTED");
  }

  async function exchange(destination: string) {
    requireCurrent();
    const response = await send(destination).catch((error: unknown) => {
      requireCurrent();
      throw error;
    });
    requireCurrent();
    return { response, address: destination };
  }

  try {
    return await exchange(address);
  } catch (error) {
    if (!replayable || !(error instanceof Error) || error.message !== "REMOTE_OFFLINE") throw error;
    for (const candidate of discover()) {
      if (candidate.id !== id || candidate.address === address) continue;
      try {
        return await exchange(candidate.address);
      } catch (candidateError) {
        if (candidateError instanceof Error && candidateError.message === "REMOTE_IDENTITY_CHANGED")
          throw error;
        throw candidateError;
      }
    }
    throw error;
  }
}
