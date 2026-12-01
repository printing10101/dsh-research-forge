import numpy as np
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.model_selection import GroupKFold, GroupShuffleSplit, cross_val_score
from sklearn.svm import SVC

WINDOW = 256
STRIDE = 256


def split_by_bearing(X, y, groups):
    splitter = GroupShuffleSplit(n_splits=1, test_size=0.2, random_state=42)
    tr, te = next(splitter.split(X, y, groups))
    return X[tr], X[te], y[tr], y[te], tr, te


X_train, X_test, y_train, y_test, tr, te = split_by_bearing(X, y, groups)
X_train_w = np.lib.stride_tricks.sliding_window_view(X_train, WINDOW)[::STRIDE]
pipe = make_pipeline(StandardScaler(), SVC())
scores = cross_val_score(pipe, X_train_w, y_train, groups=groups[tr], cv=GroupKFold())
print(scores.mean())