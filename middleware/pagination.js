const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const pagination = (req, res, next) => {
  const rawLimit = req.query.limit;
  const rawOffset = req.query.offset;

  const parsedLimit = rawLimit !== undefined ? Number.parseInt(rawLimit, 10) : DEFAULT_LIMIT;
  const parsedOffset = rawOffset !== undefined ? Number.parseInt(rawOffset, 10) : 0;

  const limit = Number.isNaN(parsedLimit)
    ? DEFAULT_LIMIT
    : Math.min(Math.max(parsedLimit, 1), MAX_LIMIT);

  const offset = Number.isNaN(parsedOffset) ? 0 : Math.max(parsedOffset, 0);

  req.pagination = { limit, offset };
  next();
};

module.exports = pagination;